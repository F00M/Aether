pragma solidity ^0.8.24;

import { AetherSwapFacet } from "../src/diamond/facets/AetherSwapFacet.sol";
import { ConfigFacet } from "../src/diamond/facets/ConfigFacet.sol";
import { IERC173 } from "../src/diamond/interfaces/IDiamond.sol";
import { IERC20V2, IWETH9V2 } from "../src/diamond/libraries/LibAsset.sol";
import { LibPoolSwap } from "../src/diamond/libraries/LibPoolSwap.sol";
import { LibAetherUsd } from "../src/diamond/libraries/LibAetherUsd.sol";
import { AetherNimbus } from "../src/dividends/AetherNimbus.sol";
import { AetherCirrus } from "../src/fees/AetherCirrus.sol";
import { AetherLock } from "../src/lock/AetherLock.sol";
import { SwapTest } from "./utils/SwapTest.sol";

struct PoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

struct Position {
    int24 tickLower;
    int24 tickUpper;
    int256 liquidityDelta;
    bytes32 salt;
}

interface IPoolManager {
    function initialize(PoolKey memory key, uint160 sqrtPriceX96) external returns (int24);
    function modifyLiquidity(PoolKey memory key, Position memory position, bytes calldata data)
        external
        returns (int256 delta, int256 fees);
    function unlock(bytes calldata data) external returns (bytes memory);
    function sync(address currency) external;
    function settle() external payable returns (uint256);
    function take(address currency, address to, uint256 amount) external;
}

contract PoolOwner {
    IPoolManager private constant MANAGER = IPoolManager(LibPoolSwap.POOL_MANAGER);

    function change(PoolKey memory key, Position memory position) external {
        MANAGER.unlock(abi.encode(key, position));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        (PoolKey memory key, Position memory position) = abi.decode(data, (PoolKey, Position));
        (int256 delta, ) = MANAGER.modifyLiquidity(key, position, "");
        _settle(key.currency0, delta >> 128);
        _settle(key.currency1, int128(delta));
        return "";
    }

    function _settle(address currency, int256 amount) private {
        if (amount > 0) MANAGER.take(currency, address(this), uint256(amount));
        if (amount >= 0) return;
        MANAGER.sync(currency);
        IERC20V2(currency).transfer(address(MANAGER), uint256(-amount));
        MANAGER.settle();
    }
}

contract AetherCirrusForkTest is SwapTest {
    address private constant DIAMOND = 0xD21D6bCF47e8b7a0611C0d1d2f718c94B0aC3334;
    AetherSwapFacet private constant DEX = AetherSwapFacet(DIAMOND);
    AetherNimbus private constant DIVIDENDS = AetherNimbus(0xB6ED97fdd003E02D0Fc4Ef581bbdF21C3cF69804);
    AetherLock private constant LOCK = AetherLock(0x35ca009e59C673bCfBD7F36d7Ae899e7D4d5FeD0);
    IWETH9V2 private constant WETH = IWETH9V2(0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14);
    IERC20V2 private constant USDC = IERC20V2(LibAetherUsd.USDC);
    IERC20V2 private constant AUSD = IERC20V2(LibAetherUsd.AUSD);
    address private constant LOCKER = 0x4d02aF17A29cdA77416A1F60Eae9092BB6d9c026;
    uint256 private constant ALL = type(uint256).max;
    uint256 private constant SPREAD = 1 days;
    IERC20V2 private constant AETHER = IERC20V2(0xF3B4326b6Ca2E50C5eE7c82F3aEA3A357aAe262A);

    AetherCirrus private cirrus;
    address private treasury;
    address private keeper = address(0xCAFE);

    function setUp() public {
        forkSepolia();
        treasury = 0xC0ffe8d7A16051eEf120C0A0D610b66e51bedd48;
        cirrus = new AetherCirrus(DIAMOND, address(DIVIDENDS), address(WETH), treasury, 5_000, SPREAD);
        vm.deal(address(cirrus), 0);
        vm.startPrank(IERC173(DIAMOND).owner());
        cirrus.setOperator(keeper);
        ConfigFacet(DIAMOND).setFee(address(cirrus), 30);
        vm.stopPrank();
        vm.deal(alice, 1 ether);
        vm.startPrank(alice);
        WETH.deposit{ value: 0.5 ether }();
        WETH.approve(DIAMOND, ALL);
        vm.stopPrank();
    }

    function test_everyFeeIsShared() public {
        uint256 wethBefore = WETH.balanceOf(treasury);
        uint256 usdcBefore = USDC.balanceOf(treasury);
        uint256 dividendsBefore = AUSD.balanceOf(address(DIVIDENDS));

        vm.startPrank(alice);
        DEX.execute(swap(address(WETH), address(USDC), 0.01 ether, _toUsdc(), dust(), alice));
        uint256 fee = USDC.balanceOf(address(cirrus));
        require(fee > 0, "the fee arrives in USDC");
        USDC.approve(DIAMOND, ALL);
        uint256 back = USDC.balanceOf(alice);
        DEX.execute(
            swap(address(USDC), address(WETH), back, legs(poolLeg(address(USDC), address(WETH), 0)), dust(), alice)
        );
        vm.stopPrank();
        uint256 wethFee = WETH.balanceOf(address(cirrus));
        require(wethFee > 0, "and in WETH");

        eq(cirrus.pay(), 0, "nothing on arrival");
        eq(USDC.balanceOf(treasury) - usdcBefore, fee - fee / 2, "the other half to the fee wallet");

        AetherSwapFacet.SwapParams memory params = swap(
            address(WETH),
            address(AUSD),
            wethFee / 2,
            legs(poolLeg(address(WETH), address(USDC), 0), ausdLeg(address(USDC), address(AUSD))),
            dust(address(USDC)),
            address(cirrus)
        );
        params.minAmountOut = 1;
        vm.prank(keeper);
        uint256 converted = cirrus.convert(params);
        require(converted > 0, "swapped");
        eq(WETH.balanceOf(treasury) - wethBefore, wethFee - wethFee / 2, "half in WETH");
        vm.warp(block.timestamp + SPREAD / 2);
        uint256 paid = cirrus.pay();
        require(paid == (fee / 2 + converted) / 2, "half of it in half a day");
        vm.warp(block.timestamp + SPREAD / 2);
        paid += cirrus.pay();
        eq(paid, fee / 2 + converted, "all of it in a day");
        eq(AUSD.balanceOf(address(DIVIDENDS)) - dividendsBefore, paid, "to the lockers");
        eq(AUSD.balanceOf(address(cirrus)) + USDC.balanceOf(address(cirrus)), 0, "nothing left");
        eq(WETH.balanceOf(address(cirrus)), 0, "nor here");
    }

    function test_lockersClaimIt() public {
        vm.prank(alice);
        DEX.execute(swap(address(WETH), address(USDC), 0.01 ether, _toUsdc(), dust(), alice));
        cirrus.pay();
        vm.warp(block.timestamp + SPREAD);
        uint256 start = DIVIDENDS.currentStart() - 1;
        uint256 locked = LOCK.lockedAt(LOCKER, start);
        uint256 total = LOCK.totalLockedAt(start);
        uint256 before = DIVIDENDS.claimable(LOCKER, ALL);
        uint256 paid = cirrus.pay();
        uint256 more = DIVIDENDS.claimable(LOCKER, ALL) - before;
        uint256 share = paid * locked / total;
        require(share > 0 && more + 1 >= share && more <= share + 1, "by what is locked");
        uint256 due = DIVIDENDS.claimable(LOCKER, ALL);
        uint256 held = AUSD.balanceOf(LOCKER);
        vm.prank(LOCKER);
        DIVIDENDS.claim(ALL);
        eq(AUSD.balanceOf(LOCKER) - held, due, "claimed");
    }

    function test_aPoolOfOnesOwnPaysTooLittle() public {
        PoolOwner owner = new PoolOwner();
        PoolKey memory key = PoolKey(address(AUSD), address(AETHER), 12_345, 60, address(0));
        vm.prank(address(DIVIDENDS));
        AUSD.transfer(address(owner), 1e6);
        IPoolManager(LibPoolSwap.POOL_MANAGER).initialize(key, 220297456572529769727737200220435382272);
        owner.change(key, Position(435_000, 437_040, 28_000_000_000_000, 0));
        vm.prank(treasury);
        AETHER.transfer(address(cirrus), 4_000 ether);

        AetherSwapFacet.SwapParams memory fair = swap(
            address(AETHER),
            address(AUSD),
            100 ether,
            legs(v4Leg(address(AETHER), v4Hop(address(USDC), 3_000, 30)), ausdLeg(address(USDC), address(AUSD))),
            dust(address(USDC)),
            address(cirrus)
        );
        fair.minAmountOut = 1;
        vm.prank(keeper);
        require(cirrus.convert(fair) > 10e6, "a sale at the market's price");

        AetherSwapFacet.SwapParams memory unfair = swap(
            address(AETHER),
            address(AUSD),
            1_900 ether,
            legs(v4Leg(address(AETHER), v4Hop(address(AUSD), 12_345, 60))),
            dust(),
            address(cirrus)
        );
        unfair.minAmountOut = 1;
        unfair.deadline = block.timestamp + 4 days;
        uint256 undone = vm.snapshotState();
        vm.warp(block.timestamp + 3 days);
        vm.prank(keeper);
        require(cirrus.convert(unfair) < 1e6, "his pool pays next to nothing");
        vm.revertToState(undone);
        vm.expectRevert(AetherCirrus.PriceTooLow.selector);
        vm.prank(keeper);
        cirrus.convert(unfair);
        (uint256 forDividends, ) = cirrus.waiting(address(AETHER));
        eq(forDividends, 1_900 ether, "still there");
    }

    function test_lockedForOneSecond() public {
        vm.prank(address(LOCK));
        AETHER.transfer(alice, 1_000_000 ether);
        vm.warp((block.timestamp / 1 hours + 1) * 1 hours - 1);
        vm.prank(address(DIVIDENDS));
        AUSD.transfer(address(cirrus), 4_800e6);
        cirrus.pay();
        vm.startPrank(alice);
        AETHER.approve(address(LOCK), 1_000_000 ether);
        LOCK.lock(1_000_000 ether);
        vm.warp(block.timestamp + 1);
        LOCK.requestUnlock(1_000_000 ether);
        vm.stopPrank();
        for (uint256 i; i < 25; i++) {
            vm.warp(block.timestamp + 59 minutes);
            cirrus.pay();
            vm.warp(block.timestamp + 1 minutes);
        }
        uint256 his = DIVIDENDS.claimable(alice, ALL);
        require(his > 0 && his < 2_400e6 / 24, "less than one hour of twenty-four");
    }

    function _toUsdc() private pure returns (AetherSwapFacet.Leg[] memory) {
        return legs(poolLeg(address(WETH), address(USDC), 0));
    }
}
