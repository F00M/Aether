pragma solidity ^0.8.24;

import { LibAetherUsd } from "../src/diamond/libraries/LibAetherUsd.sol";
import { LibPoolSwap } from "../src/diamond/libraries/LibPoolSwap.sol";
import { AetherLenticular } from "../src/peg/AetherLenticular.sol";
import { AetherLenticularProxy } from "../src/upgrade/AetherLenticularProxy.sol";
import { AetherZephyr } from "../src/upgrade/AetherZephyr.sol";
import { AetherUSD } from "../src/usd/AetherUSD.sol";
import {
    CurvePoolManager,
    CurveV3Pool,
    MockPoolManager,
    MockToken,
    MockUsdc,
    MockV2Pair,
    MockWeth,
    ReentrantToken
} from "./utils/Mocks.sol";
import { SwapTest, Vm } from "./utils/SwapTest.sol";

contract FeeDiamond {
    address public owner;
    address public feeRecipient;
    address public weth;

    constructor(address owner_, address feeRecipient_, address weth_) {
        owner = owner_;
        feeRecipient = feeRecipient_;
        weth = weth_;
    }

    function setFeeRecipient(address feeRecipient_) external {
        feeRecipient = feeRecipient_;
    }
}

contract BareBeacon {
    address public implementation = address(0xBEEF);
}

contract NextLenticular is AetherLenticular {
    constructor(address aether_) AetherLenticular(aether_) {}

    function generation() external pure returns (uint256) {
        return 2;
    }
}

contract AetherLenticularTest is SwapTest {
    uint256 private constant ONE = 1e6;
    uint256 private constant DEEP = 1_000_000 * ONE;
    uint256 private constant ETH_PRICE = 2_500;
    MockUsdc private constant USDC = MockUsdc(LibAetherUsd.USDC);
    AetherUSD private constant AUSD = AetherUSD(LibAetherUsd.AUSD);
    CurvePoolManager private constant MANAGER = CurvePoolManager(payable(LibPoolSwap.POOL_MANAGER));

    MockWeth private weth;
    FeeDiamond private diamond;
    AetherZephyr private zephyr;
    AetherLenticular private keeper;
    address private fees = address(0xFEE);

    event Restored(address indexed caller, bool indexed minted, uint256 amount, uint256 gain);
    event BeaconUpgraded(address indexed beacon);

    function setUp() public {
        weth = new MockWeth();
        vm.etch(address(USDC), address(new MockUsdc(0, 6)).code);
        vm.store(address(USDC), bytes32(uint256(3)), bytes32(uint256(6)));
        eq(USDC.decimals(), 6, "USDC decimals");
        deployAetherUsd();
        vm.etch(address(MANAGER), address(new CurvePoolManager()).code);

        diamond = new FeeDiamond(address(this), fees, address(weth));
        zephyr = new AetherZephyr(address(diamond), address(new AetherLenticular(address(diamond))), 1 days);
        keeper = AetherLenticular(payable(address(new AetherLenticularProxy(address(zephyr)))));

        USDC.mint(address(this), 100 * DEEP);
        USDC.approve(address(AUSD), type(uint256).max);
        AUSD.mint(address(this), 40 * DEEP);
        USDC.transfer(address(MANAGER), 20 * DEEP);
        AUSD.transfer(address(MANAGER), 10 * DEEP);
        vm.deal(address(MANAGER), 1_000_000 ether);
        vm.deal(address(weth), 1_000_000 ether);
    }

    function test_cheapAusdIsBoughtAndRedeemed() public {
        MockPoolManager.PoolKey memory key = _dollars(0, DEEP, 1_210_000 * ONE);
        uint256 supply = AUSD.totalSupply();
        uint256 amount = _best(DEEP, 1_210_000 * ONE, 0);
        eq(amount, 100_000 * ONE, "from 1.1 aUSD per USDC back to 1");

        vm.prank(alice);
        uint256 gain = keeper.restore(_buy(0), amount, 9_999 * ONE);

        _around(gain, 10_000 * ONE, 1, "gain");
        eq(USDC.balanceOf(fees), gain, "gain goes where the fees go");
        (uint256 usdcIn, uint256 ausdIn) = MANAGER.reservesOf(key);
        _around(usdcIn, ausdIn, 2, "pool at one for one");
        eq(AUSD.totalSupply(), supply - amount - gain, "what was bought is redeemed");
        _clean();
    }

    function test_dearAusdIsMintedAndSold() public {
        MockPoolManager.PoolKey memory key = _dollars(0, 1_210_000 * ONE, DEEP);
        uint256 supply = AUSD.totalSupply();
        uint256 gain = keeper.restore(_sell(0), 100_000 * ONE, 0);

        _around(gain, 10_000 * ONE, 1, "gain");
        eq(USDC.balanceOf(fees), gain, "gain goes where the fees go");
        (uint256 usdcIn, uint256 ausdIn) = MANAGER.reservesOf(key);
        _around(usdcIn, ausdIn, 2, "pool at one for one");
        eq(AUSD.totalSupply(), supply + 100_000 * ONE, "what was sold is minted");
        _clean();
    }

    function test_nothingToDoAtThePeg() public {
        _dollars(0, DEEP, DEEP);
        vm.expectRevert("price limit");
        keeper.restore(_buy(0), 1_000 * ONE, 0);
        vm.expectRevert("price limit");
        keeper.restore(_sell(0), 1_000 * ONE, 0);
        _v2(address(USDC), DEEP, address(AUSD), DEEP);
        AetherLenticular.Hop[] memory path = new AetherLenticular.Hop[](1);
        path[0] = _hop(AetherLenticular.Version.V2, address(USDC), address(AUSD), 0);
        vm.expectRevert(AetherLenticular.PastPeg.selector);
        keeper.restore(path, 1_000 * ONE, 0);
    }

    function test_wrongDirectionIsRefused() public {
        _dollars(0, DEEP, 1_210_000 * ONE);
        vm.expectRevert("price limit");
        keeper.restore(_sell(0), 1_000 * ONE, 0);
    }

    function test_directPoolsStopAtOneForOne() public {
        _dollars(0, DEEP, 1_210_000 * ONE);
        keeper.restore(_buy(0), 1_000 * ONE, 0);
        eq(MANAGER.lastLimit(), 1 << 96, "limit when aUSD is bought");
        _dollars(0, 1_210_000 * ONE, DEEP);
        keeper.restore(_sell(0), 1_000 * ONE, 0);
        eq(MANAGER.lastLimit(), 1 << 96, "limit when aUSD is sold");

        address pool = _v3(address(USDC), DEEP, address(AUSD), 1_210_000 * ONE, 100);
        AetherLenticular.Hop[] memory path = new AetherLenticular.Hop[](1);
        path[0] = _hop(AetherLenticular.Version.V3, address(USDC), address(AUSD), 100);
        _priceOf(pool, (1 << 96) - 1);
        vm.expectRevert(AetherLenticular.PastPeg.selector);
        keeper.restore(path, 1_000 * ONE, 0);
        _priceOf(pool, 1 << 96);
        keeper.restore(path, 1_000 * ONE, 0);

        pool = _v3(address(USDC), 1_210_000 * ONE, address(AUSD), 1, 500);
        _give(address(AUSD), pool, DEEP);
        path[0] = _hop(AetherLenticular.Version.V3, address(AUSD), address(USDC), 500);
        _priceOf(pool, (1 << 96) + 1);
        vm.expectRevert(AetherLenticular.PastPeg.selector);
        keeper.restore(path, 1_000 * ONE, 0);
        _priceOf(pool, 1 << 96);
        keeper.restore(path, 1_000 * ONE, 0);
        _clean();
    }

    function test_theLastDollarMustNotLose() public {
        _v2(address(USDC), DEEP, address(AUSD), 1_210_000 * ONE);
        AetherLenticular.Hop[] memory path = new AetherLenticular.Hop[](1);
        path[0] = _hop(AetherLenticular.Version.V2, address(USDC), address(AUSD), 0);
        uint256 most;
        for (uint256 step = 200_000 * ONE; step > 0; step /= 2) {
            uint256 state = vm.snapshotState();
            try keeper.restore(path, most + step, 0) {
                most += step;
            } catch {}
            vm.revertToState(state);
        }
        keeper.restore(path, most, 0);
        address pair = LibPoolSwap.pairV2(address(USDC), address(AUSD));
        uint256 paid = USDC.balanceOf(pair);
        _around(AUSD.balanceOf(pair) * 997 / 1_000, paid, paid * 3 / 1e6, "stops where the next dollar would lose");
    }

    function test_oneMispricingCannotPayForAnother() public {
        _dollars(0, DEEP, 1_210_000 * ONE);
        _dollars(500, DEEP, DEEP);
        _dollars(100, 9 * DEEP, 9 * DEEP);
        AetherLenticular.Hop[] memory path = new AetherLenticular.Hop[](3);
        path[0] = _hop(AetherLenticular.Version.V4, address(USDC), address(AUSD), 0);
        path[1] = _hop(AetherLenticular.Version.V4, address(AUSD), address(USDC), 500);
        path[2] = _hop(AetherLenticular.Version.V4, address(USDC), address(AUSD), 100);
        vm.expectRevert(AetherLenticular.InvalidPath.selector);
        keeper.restore(path, 41_000 * ONE, 0);

        path = new AetherLenticular.Hop[](2);
        path[0] = _hop(AetherLenticular.Version.V4, address(USDC), address(AUSD), 0);
        path[1] = _hop(AetherLenticular.Version.V4, address(AUSD), address(AUSD), 100);
        vm.expectRevert(bytes("pool"));
        keeper.restore(path, 41_000 * ONE, 0);
        path[1].version = AetherLenticular.Version.V3;
        vm.expectRevert(LibPoolSwap.PoolDoesNotExist.selector);
        keeper.restore(path, 41_000 * ONE, 0);
        path[1].version = AetherLenticular.Version.V2;
        vm.expectRevert(LibPoolSwap.PoolDoesNotExist.selector);
        keeper.restore(path, 41_000 * ONE, 0);
    }

    function test_saysWhatItDid() public {
        _dollars(0, DEEP, 1_210_000 * ONE);
        _dollars(100, 1_210_000 * ONE, DEEP);
        uint256 state = vm.snapshotState();
        uint256 bought = keeper.restore(_buy(0), 50_000 * ONE, 0);
        uint256 sold = keeper.restore(_sell(100), 40_000 * ONE, 0);
        vm.revertToState(state);
        vm.expectEmit(address(keeper));
        emit Restored(alice, false, 50_000 * ONE, bought);
        vm.prank(alice);
        keeper.restore(_buy(0), 50_000 * ONE, 0);
        vm.expectEmit(address(keeper));
        emit Restored(address(this), true, 40_000 * ONE, sold);
        keeper.restore(_sell(100), 40_000 * ONE, 0);
    }

    function test_neverPushedPastThePeg() public {
        _dollars(0, DEEP, 1_210_000 * ONE);
        vm.expectRevert(AetherLenticular.PastPeg.selector);
        keeper.restore(_buy(0), 102_000 * ONE, 0);
        vm.expectRevert(AetherLenticular.PastPeg.selector);
        keeper.restore(_buy(0), 200_000 * ONE, 0);
        keeper.restore(_buy(0), 100_000 * ONE, 0);
        vm.expectRevert(AetherLenticular.PastPeg.selector);
        keeper.restore(_buy(0), 1_000 * ONE, 0);
    }

    function test_poolWithAFeeStopsAtItsFee() public {
        MockPoolManager.PoolKey memory key = _dollars(3000, DEEP, 1_210_000 * ONE);
        uint256 amount = _best(DEEP, 1_210_000 * ONE, 3000) * 99 / 100;
        keeper.restore(_buy(3000), amount, 0);
        (uint256 usdcIn, uint256 ausdIn) = MANAGER.reservesOf(key);
        require(ausdIn * 1_000 > usdcIn * 1_002 && ausdIn * 1_000 < usdcIn * 1_006, "within the fee");
        vm.expectRevert(AetherLenticular.PastPeg.selector);
        keeper.restore(_buy(3000), 1_000 * ONE, 0);
        _clean();
    }

    function test_leastGainHolds() public {
        _dollars(0, DEEP, 1_210_000 * ONE);
        uint256 state = vm.snapshotState();
        uint256 gain = keeper.restore(_buy(0), 50_000 * ONE, 0);
        vm.revertToState(state);
        vm.expectRevert(abi.encodeWithSelector(AetherLenticular.TooLittleGained.selector, gain));
        keeper.restore(_buy(0), 50_000 * ONE, gain + 1);
        eq(keeper.restore(_buy(0), 50_000 * ONE, gain), gain, "exactly enough");
    }

    function test_throughNativeEthAndWeth() public {
        MANAGER.open(_nativeKey(address(AUSD)), 400 ether, 1_100_000 * ONE);
        _v3(address(USDC), 10 * DEEP, address(weth), 4_000 ether, 500);
        AetherLenticular.Hop[] memory path = new AetherLenticular.Hop[](2);
        path[0] = _hop(AetherLenticular.Version.V3, address(USDC), address(weth), 500);
        path[1] = _hop(AetherLenticular.Version.V4, address(0), address(AUSD), 0);
        uint256 gain = keeper.restore(path, 40_000 * ONE, 1_000 * ONE);
        eq(USDC.balanceOf(fees), gain, "gain");
        (uint256 ethIn, uint256 ausdIn) = MANAGER.reservesOf(_nativeKey(address(AUSD)));
        require(ausdIn * 1e18 / ethIn < 2_550 * ONE, "aUSD per ETH came down");
        eq(MANAGER.lastLimit(), LibPoolSwap.MIN_SQRT_RATIO_PLUS_ONE, "no limit in a pool without a peg");
        _clean();
    }

    function test_throughNativeEthAndWethTheOtherWay() public {
        MANAGER.open(_nativeKey(address(AUSD)), 440 ether, DEEP);
        _v3(address(USDC), 10 * DEEP, address(weth), 4_000 ether, 500);
        AetherLenticular.Hop[] memory path = new AetherLenticular.Hop[](2);
        path[0] = _hop(AetherLenticular.Version.V4, address(AUSD), address(0), 0);
        path[1] = _hop(AetherLenticular.Version.V3, address(weth), address(USDC), 500);
        uint256 gain = keeper.restore(path, 40_000 * ONE, 1_000 * ONE);
        eq(USDC.balanceOf(fees), gain, "gain");
        eq(MANAGER.lastLimit(), LibPoolSwap.MAX_SQRT_RATIO_MINUS_ONE, "no limit in a pool without a peg");
        _clean();
    }

    function test_throughPairsAndAThirdToken() public {
        MockToken mid = new MockToken(0);
        mid.mint(address(this), 10_000_000 ether);
        _v2(address(AUSD), 1_200_000 * ONE, address(mid), 1_000_000 ether);
        _v3(address(USDC), 5 * DEEP, address(mid), 5_000_000 ether, 3000);
        AetherLenticular.Hop[] memory path = new AetherLenticular.Hop[](2);
        path[0] = _hop(AetherLenticular.Version.V3, address(USDC), address(mid), 3000);
        path[1] = _hop(AetherLenticular.Version.V2, address(mid), address(AUSD), 0);
        uint256 gain = keeper.restore(path, 60_000 * ONE, 1_000 * ONE);
        eq(USDC.balanceOf(fees), gain, "gain");
        eq(mid.balanceOf(address(keeper)), 0, "nothing of the third token left");
        _clean();
    }

    function test_directV2AndV3Pools() public {
        _v2(address(USDC), DEEP, address(AUSD), 1_210_000 * ONE);
        AetherLenticular.Hop[] memory path = new AetherLenticular.Hop[](1);
        path[0] = _hop(AetherLenticular.Version.V2, address(USDC), address(AUSD), 0);
        uint256 first = keeper.restore(path, _best(DEEP, 1_210_000 * ONE, 3000) * 99 / 100, 1);

        _v3(address(USDC), 1_210_000 * ONE, address(AUSD), DEEP, 100);
        path[0] = _hop(AetherLenticular.Version.V3, address(AUSD), address(USDC), 100);
        uint256 second = keeper.restore(path, _best(DEEP, 1_210_000 * ONE, 100) * 99 / 100, 1);
        eq(USDC.balanceOf(fees), first + second, "gains");
        _clean();
    }

    function test_pathsThatAreNotOnes() public {
        _dollars(0, DEEP, 1_210_000 * ONE);
        AetherLenticular.Hop[] memory none = new AetherLenticular.Hop[](0);
        vm.expectRevert(AetherLenticular.InvalidPath.selector);
        keeper.restore(none, ONE, 0);

        AetherLenticular.Hop[] memory path = new AetherLenticular.Hop[](1);
        path[0] = _hop(AetherLenticular.Version.V4, address(weth), address(AUSD), 0);
        vm.expectRevert(AetherLenticular.InvalidPath.selector);
        keeper.restore(path, ONE, 0);
        path[0] = _hop(AetherLenticular.Version.V4, address(USDC), address(weth), 0);
        vm.expectRevert(AetherLenticular.InvalidPath.selector);
        keeper.restore(path, ONE, 0);
        path[0] = _hop(AetherLenticular.Version.V4, address(AUSD), address(weth), 0);
        vm.expectRevert(AetherLenticular.InvalidPath.selector);
        keeper.restore(path, ONE, 0);
        path[0] = _hop(AetherLenticular.Version.V4, address(USDC), address(USDC), 0);
        vm.expectRevert(AetherLenticular.InvalidPath.selector);
        keeper.restore(path, ONE, 0);
        path[0] = _hop(AetherLenticular.Version.V4, address(AUSD), address(AUSD), 0);
        vm.expectRevert(AetherLenticular.InvalidPath.selector);
        keeper.restore(path, ONE, 0);
    }

    function test_hopsMustConnect() public {
        MockToken mid = new MockToken(0);
        mid.mint(address(this), 10_000_000 ether);
        _v3(address(USDC), 5 * DEEP, address(mid), 5_000_000 ether, 3000);
        _v3(address(USDC), 5 * DEEP, address(weth), 2_000 ether, 3000);
        MANAGER.open(_nativeKey(address(AUSD)), 400 ether, 1_100_000 * ONE);
        AetherLenticular.Hop[] memory path = new AetherLenticular.Hop[](2);
        path[0] = _hop(AetherLenticular.Version.V3, address(USDC), address(mid), 3000);
        path[1] = _hop(AetherLenticular.Version.V4, address(0), address(AUSD), 0);
        vm.expectRevert(AetherLenticular.InvalidPath.selector);
        keeper.restore(path, 1_000 * ONE, 0);
        path[0] = _hop(AetherLenticular.Version.V3, address(USDC), address(weth), 3000);
        path[1] = _hop(AetherLenticular.Version.V4, address(mid), address(AUSD), 0);
        vm.expectRevert(AetherLenticular.InvalidPath.selector);
        keeper.restore(path, 1_000 * ONE, 0);
        path[0] = _hop(AetherLenticular.Version.V3, address(USDC), address(mid), 3000);
        path[1] = _hop(AetherLenticular.Version.V4, address(weth), address(AUSD), 0);
        vm.expectRevert(AetherLenticular.InvalidPath.selector);
        keeper.restore(path, 1_000 * ONE, 0);
    }

    function test_poolsThatDoNotExist() public {
        AetherLenticular.Hop[] memory path = new AetherLenticular.Hop[](1);
        path[0] = _hop(AetherLenticular.Version.V3, address(USDC), address(AUSD), 100);
        vm.expectRevert(LibPoolSwap.PoolDoesNotExist.selector);
        keeper.restore(path, ONE, 0);
        path[0] = _hop(AetherLenticular.Version.V2, address(USDC), address(AUSD), 0);
        vm.expectRevert(LibPoolSwap.PoolDoesNotExist.selector);
        keeper.restore(path, ONE, 0);
        path[0] = _hop(AetherLenticular.Version.V4, address(USDC), address(AUSD), 100);
        vm.expectRevert("not initialized");
        keeper.restore(path, ONE, 0);
    }

    function test_amountsOutOfRange() public {
        _dollars(0, DEEP, 1_210_000 * ONE);
        vm.expectRevert(AetherLenticular.InvalidAmount.selector);
        keeper.restore(_buy(0), 99, 0);
        eq(keeper.restore(_buy(0), 100, 0), 20, "the least there is");
        vm.expectRevert(AetherLenticular.InvalidAmount.selector);
        keeper.restore(_buy(0), uint256(uint128(type(int128).max)) + 1, 0);
        uint256 held = USDC.balanceOf(address(MANAGER));
        vm.expectRevert("balance");
        keeper.restore(_buy(0), held + 1, 0);
    }

    function test_partlyFilledSwapsAreRefused() public {
        MockPoolManager.PoolKey memory key = _dollars(0, DEEP, 1_210_000 * ONE);
        MANAGER.limit(key, 1_000 * ONE);
        vm.expectRevert(AetherLenticular.PastPeg.selector);
        keeper.restore(_buy(0), 50_000 * ONE, 0);

        _v3(address(USDC), 10 * DEEP, address(weth), 4_000 ether, 500);
        AetherLenticular.Hop[] memory eth = new AetherLenticular.Hop[](2);
        eth[0] = _hop(AetherLenticular.Version.V3, address(USDC), address(weth), 500);
        eth[1] = _hop(AetherLenticular.Version.V4, address(0), address(AUSD), 0);
        MANAGER.open(_nativeKey(address(AUSD)), 400 ether, 1_100_000 * ONE);
        MANAGER.limit(_nativeKey(address(AUSD)), 1 ether);
        vm.expectRevert(LibPoolSwap.InsufficientLiquidity.selector);
        keeper.restore(eth, 40_000 * ONE, 0);
        MANAGER.open(_nativeKey(address(AUSD)), 400 ether, 1);
        vm.expectRevert(LibPoolSwap.InsufficientLiquidity.selector);
        keeper.restore(eth, 100, 0);

        address pool = _v3(address(USDC), DEEP, address(AUSD), 1_210_000 * ONE, 100);
        CurveV3Pool(pool).limit(1_000 * ONE);
        AetherLenticular.Hop[] memory path = new AetherLenticular.Hop[](1);
        path[0] = _hop(AetherLenticular.Version.V3, address(USDC), address(AUSD), 100);
        vm.expectRevert(LibPoolSwap.InsufficientLiquidity.selector);
        keeper.restore(path, 50_000 * ONE, 0);
    }

    function test_callbacksAreClosed() public {
        USDC.mint(address(keeper), 1_000 * ONE);
        AetherLenticular.Hop[] memory path = _buy(0);
        vm.prank(mallory);
        vm.expectRevert(AetherLenticular.NotPoolManager.selector);
        keeper.unlockCallback(abi.encode(path, 1_000 * ONE));
        vm.prank(mallory);
        vm.expectRevert(LibPoolSwap.PoolSwapUnauthorized.selector);
        keeper.uniswapV3SwapCallback(int256(1_000 * ONE), 0, abi.encode(address(USDC)));
        address pool = _v3(address(USDC), DEEP, address(AUSD), DEEP, 100);
        vm.prank(pool);
        vm.expectRevert(LibPoolSwap.PoolSwapUnauthorized.selector);
        keeper.uniswapV3SwapCallback(int256(1_000 * ONE), 0, abi.encode(address(USDC)));
    }

    function test_aTokenOnTheWayCannotComeBackIn() public {
        ReentrantToken mid = new ReentrantToken();
        mid.mint(address(this), 10_000_000 ether);
        _v3(address(USDC), 5 * DEEP, address(mid), 5_000_000 ether, 3000);
        _v2(address(AUSD), 1_200_000 * ONE, address(mid), 1_000_000 ether);
        _dollars(0, DEEP, 1_210_000 * ONE);
        mid.armTransfer(address(keeper), abi.encodeCall(AetherLenticular.restore, (_buy(0), 10_000 * ONE, 0)));
        AetherLenticular.Hop[] memory path = new AetherLenticular.Hop[](2);
        path[0] = _hop(AetherLenticular.Version.V3, address(USDC), address(mid), 3000);
        path[1] = _hop(AetherLenticular.Version.V2, address(mid), address(AUSD), 0);
        uint256 gain = keeper.restore(path, 60_000 * ONE, 0);
        require(mid.tried() && !mid.succeeded(), "came back in");
        eq(USDC.balanceOf(fees), gain, "gain");
        _clean();
    }

    function test_taxedTokenOnTheWayIsRefused() public {
        MockToken mid = new MockToken(100);
        mid.mint(address(this), 10_000_000 ether);
        _v3(address(USDC), 5 * DEEP, address(mid), 5_000_000 ether, 3000);
        _v3(address(AUSD), 2 * DEEP, address(mid), 1_000_000 ether, 3000);
        AetherLenticular.Hop[] memory path = new AetherLenticular.Hop[](2);
        path[0] = _hop(AetherLenticular.Version.V3, address(USDC), address(mid), 3000);
        path[1] = _hop(AetherLenticular.Version.V3, address(mid), address(AUSD), 3000);
        vm.expectRevert();
        keeper.restore(path, 60_000 * ONE, 0);
    }

    function test_whatWasSentHereCountsAsNoGain() public {
        _dollars(0, DEEP, DEEP);
        USDC.mint(address(keeper), 5_000 * ONE);
        vm.expectRevert("price limit");
        keeper.restore(_buy(0), 1_000 * ONE, 0);

        _dollars(500, DEEP, 1_210_000 * ONE);
        uint256 gain = keeper.restore(_buy(500), 50_000 * ONE, 0);
        require(gain < 10_000 * ONE, "gain without it");
        eq(USDC.balanceOf(fees), gain + 5_000 * ONE, "goes with the fees");
        _clean();
    }

    function test_gainFollowsTheFeeRecipient() public {
        _dollars(0, DEEP, 1_210_000 * ONE);
        diamond.setFeeRecipient(alice);
        uint256 gain = keeper.restore(_buy(0), 50_000 * ONE, 0);
        eq(USDC.balanceOf(alice), gain, "the one of now");
        eq(USDC.balanceOf(fees), 0, "not the one before");
    }

    function test_deployment() public {
        vm.expectRevert(AetherLenticular.InvalidAddress.selector);
        new AetherLenticular(mallory);
        FeeDiamond bare = new FeeDiamond(address(this), fees, mallory);
        vm.expectRevert(AetherLenticular.InvalidAddress.selector);
        new AetherLenticular(address(bare));
        vm.expectRevert(AetherLenticularProxy.InvalidBeacon.selector);
        new AetherLenticularProxy(mallory);
        address bareBeacon = address(new BareBeacon());
        vm.expectRevert(AetherLenticularProxy.InvalidBeacon.selector);
        new AetherLenticularProxy(bareBeacon);
        vm.recordLogs();
        address proxy = address(new AetherLenticularProxy(address(zephyr)));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        require(logs.length == 1 && logs[0].emitter == proxy, "one event");
        eq(uint256(logs[0].topics[0]), uint256(BeaconUpgraded.selector), "BeaconUpgraded");
        eq(uint256(logs[0].topics[1]), uint160(address(zephyr)), "the beacon");
        eq(uint160(address(keeper.aether())), uint160(address(diamond)), "diamond");
        eq(uint160(address(keeper.weth())), uint160(address(weth)), "WETH");
        bytes32 slot = bytes32(uint256(keccak256("eip1967.proxy.beacon")) - 1);
        eq(uint256(vm.load(address(keeper), slot)), uint160(address(zephyr)), "beacon slot");
    }

    function test_upgrade() public {
        address next = address(new NextLenticular(address(diamond)));
        zephyr.propose(next);
        vm.expectRevert();
        NextLenticular(payable(address(keeper))).generation();
        vm.warp(block.timestamp + 1 days);
        zephyr.upgrade();
        eq(NextLenticular(payable(address(keeper))).generation(), 2, "new code");
        _dollars(0, DEEP, 1_210_000 * ONE);
        uint256 gain = keeper.restore(_buy(0), 50_000 * ONE, 0);
        eq(USDC.balanceOf(fees), gain, "still works");
    }

    function testFuzz_neverLosesNorPassesThePeg(uint96 usdcSeed, uint96 ausdSeed, uint96 amountSeed, uint16 feeSeed)
        public
    {
        uint256 usdcIn = 1_000 * ONE + usdcSeed % (5 * DEEP);
        uint256 ausdIn = 1_000 * ONE + ausdSeed % (5 * DEEP);
        uint256 amount = 100 + amountSeed % (2 * DEEP);
        uint24 fee = uint24(feeSeed % 10_001);
        MockPoolManager.PoolKey memory key = _dollars(fee, usdcIn, ausdIn);
        bool buys = ausdIn > usdcIn;
        uint256 inPool = USDC.balanceOf(address(MANAGER));
        uint256 backing = USDC.balanceOf(address(AUSD)) - AUSD.totalSupply();

        try keeper.restore(buys ? _buy(fee) : _sell(fee), amount, 0) returns (uint256 gain) {
            eq(USDC.balanceOf(fees), gain, "gain");
            (uint256 usdcAfter, uint256 ausdAfter) = MANAGER.reservesOf(key);
            require(buys ? ausdAfter >= usdcAfter : usdcAfter >= ausdAfter, "past the peg");
        } catch {
            eq(USDC.balanceOf(address(MANAGER)), inPool, "undone");
        }
        eq(USDC.balanceOf(address(AUSD)) - AUSD.totalSupply(), backing, "backing");
        _clean();
    }

    function testFuzz_theBestAmountWorks(uint96 usdcSeed, uint96 ausdSeed, uint16 feeSeed) public {
        uint256 usdcIn = 100_000 * ONE + usdcSeed % (5 * DEEP);
        uint256 ausdIn = 100_000 * ONE + ausdSeed % (5 * DEEP);
        uint24 fee = uint24(feeSeed % 3_001);
        _dollars(fee, usdcIn, ausdIn);
        bool buys = ausdIn > usdcIn;
        (uint256 less, uint256 more) = buys ? (usdcIn, ausdIn) : (ausdIn, usdcIn);
        if (more * 1000 < less * 1010) return;
        uint256 amount = _best(less, more, fee) * 99 / 100;
        uint256 gain = keeper.restore(buys ? _buy(fee) : _sell(fee), amount, 1);
        require(gain > 0, "gain");
        _clean();
    }

    function _hop(AetherLenticular.Version version, address tokenIn, address tokenOut, uint24 fee)
        private
        pure
        returns (AetherLenticular.Hop memory)
    {
        return AetherLenticular.Hop(version, tokenIn, tokenOut, fee, 1);
    }

    function _buy(uint24 fee) private pure returns (AetherLenticular.Hop[] memory path) {
        path = new AetherLenticular.Hop[](1);
        path[0] = _hop(AetherLenticular.Version.V4, address(USDC), address(AUSD), fee);
    }

    function _sell(uint24 fee) private pure returns (AetherLenticular.Hop[] memory path) {
        path = new AetherLenticular.Hop[](1);
        path[0] = _hop(AetherLenticular.Version.V4, address(AUSD), address(USDC), fee);
    }

    function _dollars(uint24 fee, uint256 usdcIn, uint256 ausdIn)
        private
        returns (MockPoolManager.PoolKey memory key)
    {
        key = MockPoolManager.PoolKey(address(USDC), address(AUSD), fee, 1, address(0));
        MANAGER.open(key, usdcIn, ausdIn);
    }

    function _nativeKey(address token) private pure returns (MockPoolManager.PoolKey memory) {
        return MockPoolManager.PoolKey(address(0), token, 0, 1, address(0));
    }

    function _v3(address tokenA, uint256 amountA, address tokenB, uint256 amountB, uint24 fee)
        private
        returns (address pool)
    {
        pool = LibPoolSwap.poolV3(tokenA, tokenB, fee);
        vm.etch(pool, address(new CurveV3Pool()).code);
        (address token0, address token1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        CurveV3Pool(pool).setUp(token0, token1, fee);
        _give(tokenA, pool, amountA);
        _give(tokenB, pool, amountB);
    }

    function _v2(address tokenA, uint256 amountA, address tokenB, uint256 amountB) private {
        address pair = LibPoolSwap.pairV2(tokenA, tokenB);
        vm.etch(pair, address(new MockV2Pair()).code);
        _give(tokenA, pair, amountA);
        _give(tokenB, pair, amountB);
        (address token0, address token1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        MockV2Pair(pair).setUp(token0, token1);
    }

    function _priceOf(address pool, uint160 price) private {
        vm.mockCall(pool, abi.encodeWithSelector(CurveV3Pool.slot0.selector), abi.encode(price, 0, 0, 0, 0, 0, true));
    }

    function _give(address token, address to, uint256 amount) private {
        if (token == address(weth)) weth.mint(address(this), amount);
        MockToken(token).transfer(to, amount);
    }

    function _best(uint256 reserveIn, uint256 reserveOut, uint256 fee) private pure returns (uint256) {
        uint256 kept = 1e6 - fee;
        return (_sqrt(reserveIn * reserveOut / 1e6 * kept) - reserveIn) * 1e6 / kept;
    }

    function _sqrt(uint256 x) private pure returns (uint256 y) {
        uint256 z = (x + 1) / 2;
        y = x;
        while (z < y) {
            y = z;
            z = (x / z + z) / 2;
        }
    }

    function _around(uint256 actual, uint256 expected, uint256 off, string memory what) private pure {
        require(actual <= expected + off && actual + off >= expected, what);
    }

    function _clean() private view {
        eq(USDC.balanceOf(address(keeper)), 0, "USDC left");
        eq(AUSD.balanceOf(address(keeper)), 0, "aUSD left");
        eq(weth.balanceOf(address(keeper)), 0, "WETH left");
        eq(address(keeper).balance, 0, "ETH left");
        eq(USDC.allowance(address(keeper), address(AUSD)), 0, "allowance left");
        eq(USDC.balanceOf(address(AUSD)), AUSD.totalSupply(), "aUSD backed");
    }
}
