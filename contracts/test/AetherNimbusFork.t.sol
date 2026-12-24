pragma solidity ^0.8.24;

import { AetherSwapFacet } from "../src/diamond/facets/AetherSwapFacet.sol";
import { IDiamondCut, IERC173 } from "../src/diamond/interfaces/IDiamond.sol";
import { IERC20V2, IWETH9V2 } from "../src/diamond/libraries/LibAsset.sol";
import { LibAetherUsd } from "../src/diamond/libraries/LibAetherUsd.sol";
import { AetherNimbus } from "../src/dividends/AetherNimbus.sol";
import { AetherLock } from "../src/lock/AetherLock.sol";
import { AetherUSD } from "../src/usd/AetherUSD.sol";
import { SwapTest } from "./utils/SwapTest.sol";

interface ICircle {
    function masterMinter() external view returns (address);
    function configureMinter(address minter, uint256 allowance) external returns (bool);
    function mint(address to, uint256 amount) external returns (bool);
}

contract AetherNimbusForkTest is SwapTest {
    address private constant DIAMOND = 0xD21D6bCF47e8b7a0611C0d1d2f718c94B0aC3334;
    AetherSwapFacet private constant DEX = AetherSwapFacet(DIAMOND);
    AetherLock private constant LOCK = AetherLock(0x35ca009e59C673bCfBD7F36d7Ae899e7D4d5FeD0);
    IERC20V2 private constant AETHER = IERC20V2(0xF3B4326b6Ca2E50C5eE7c82F3aEA3A357aAe262A);
    IWETH9V2 private constant WETH = IWETH9V2(0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14);
    IERC20V2 private constant USDC = IERC20V2(LibAetherUsd.USDC);
    AetherUSD private constant AUSD = AetherUSD(LibAetherUsd.AUSD);
    address private constant TREASURY = 0xC0ffe8d7A16051eEf120C0A0D610b66e51bedd48;
    uint256 private constant PERIOD = 1 hours;
    uint256 private constant ALL = type(uint256).max;

    AetherNimbus private dividends;

    function setUp() public {
        forkSepolia();
        deployAetherUsd();
        IDiamondCut.FacetCut[] memory cut = new IDiamondCut.FacetCut[](1);
        cut[0] = IDiamondCut.FacetCut(
            address(new AetherSwapFacet()), IDiamondCut.FacetCutAction.Replace, swapSelectors()
        );
        vm.prank(IERC173(DIAMOND).owner());
        IDiamondCut(DIAMOND).diamondCut(cut, address(0), "");
        dividends = new AetherNimbus(address(AUSD), address(LOCK), PERIOD);
    }

    function test_alreadyLockedNeedsNoMove() public {
        uint256 before = LOCK.totalLocked();
        uint256 locked = 100_000 ether;
        vm.prank(TREASURY);
        AETHER.transfer(alice, locked);
        vm.startPrank(alice);
        AETHER.approve(address(LOCK), locked);
        LOCK.lock(locked);
        vm.stopPrank();

        vm.warp(block.timestamp + PERIOD);
        uint256 amount = _fundFromUsdc(100e6);
        (,, uint256 totalLocked) = dividends.roundAt(0);
        eq(totalLocked, before + locked, "everyone in the live lock");
        uint256 share = amount * locked / totalLocked;
        require(share > 0 && share < amount, "a part of it");
        eq(dividends.claimable(alice, ALL), share, "by what is locked");
        vm.startPrank(alice);
        eq(dividends.claim(ALL), share, "claimed");
        eq(AUSD.balanceOf(alice), share, "in aUSD");
        eq(AUSD.balanceOf(address(dividends)), amount - share, "the rest waits for the others");
        AUSD.redeem(alice, share);
        vm.stopPrank();
        eq(USDC.balanceOf(alice), share, "worth as much USDC");
    }

    function test_feesInAnotherTokenBecomeDividends() public {
        uint256 fees = 0.002 ether;
        require(WETH.balanceOf(TREASURY) >= fees, "the fee wallet holds WETH");
        vm.startPrank(TREASURY);
        WETH.approve(DIAMOND, fees);
        AetherSwapFacet.Leg[] memory route = legs(
            poolLeg(address(WETH), address(USDC), 0),
            ausdLeg(address(USDC), address(AUSD))
        );
        uint256 held = AUSD.balanceOf(TREASURY);
        uint256 amount = DEX.execute(swap(address(WETH), address(AUSD), fees, route, dust(), TREASURY));
        eq(AUSD.balanceOf(TREASURY) - held, amount, "paid in aUSD");
        AUSD.approve(address(dividends), amount);
        dividends.fund(amount);
        vm.stopPrank();
        eq(AUSD.balanceOf(address(dividends)), amount, "all of it shared");
        eq(AUSD.balanceOf(TREASURY), held, "none of it kept");
    }

    function _fundFromUsdc(uint256 amount) private returns (uint256) {
        vm.prank(ICircle(address(USDC)).masterMinter());
        ICircle(address(USDC)).configureMinter(address(this), amount);
        ICircle(address(USDC)).mint(TREASURY, amount);
        vm.startPrank(TREASURY);
        USDC.approve(address(AUSD), amount);
        AUSD.mint(TREASURY, amount);
        AUSD.approve(address(dividends), amount);
        dividends.fund(amount);
        vm.stopPrank();
        return amount;
    }
}
