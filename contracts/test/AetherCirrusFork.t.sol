pragma solidity ^0.8.24;

import { AetherSwapFacet } from "../src/diamond/facets/AetherSwapFacet.sol";
import { ConfigFacet } from "../src/diamond/facets/ConfigFacet.sol";
import { IERC173 } from "../src/diamond/interfaces/IDiamond.sol";
import { IERC20V2, IWETH9V2 } from "../src/diamond/libraries/LibAsset.sol";
import { LibAetherUsd } from "../src/diamond/libraries/LibAetherUsd.sol";
import { AetherNimbus } from "../src/dividends/AetherNimbus.sol";
import { AetherCirrus } from "../src/fees/AetherCirrus.sol";
import { AetherLock } from "../src/lock/AetherLock.sol";
import { SwapTest } from "./utils/SwapTest.sol";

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

    AetherCirrus private cirrus;
    address private treasury;
    address private keeper = address(0xCAFE);

    function setUp() public {
        forkSepolia();
        treasury = 0xC0ffe8d7A16051eEf120C0A0D610b66e51bedd48;
        cirrus = new AetherCirrus(DIAMOND, address(DIVIDENDS), address(WETH), treasury, 5_000);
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

        uint256 paid = cirrus.pay();
        eq(paid, fee / 2, "half of it");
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
        eq(AUSD.balanceOf(address(DIVIDENDS)) - dividendsBefore, paid + converted, "all the rest to the lockers");
        eq(AUSD.balanceOf(address(cirrus)) + USDC.balanceOf(address(cirrus)), 0, "nothing left");
        eq(WETH.balanceOf(address(cirrus)), 0, "nor here");
    }

    function test_lockersClaimIt() public {
        vm.prank(alice);
        DEX.execute(swap(address(WETH), address(USDC), 0.01 ether, _toUsdc(), dust(), alice));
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

    function _toUsdc() private pure returns (AetherSwapFacet.Leg[] memory) {
        return legs(poolLeg(address(WETH), address(USDC), 0));
    }
}
