pragma solidity ^0.8.24;

import { AetherLock } from "../../src/lock/AetherLock.sol";
import { AetherStratus } from "../../src/stake/AetherStratus.sol";
import { AetherStratusProxy } from "../../src/upgrade/AetherStratusProxy.sol";
import { AetherZephyr } from "../../src/upgrade/AetherZephyr.sol";
import { MockToken } from "./Mocks.sol";
import { SwapTest } from "./SwapTest.sol";

contract MockDiamond {
    address public owner;

    constructor(address owner_) {
        owner = owner_;
    }

    function hand(address owner_) external {
        owner = owner_;
    }
}

contract NextStratus is AetherStratus {
    uint256 public extra;

    constructor(address aether_, address rewardToken_, address lock_) AetherStratus(aether_, rewardToken_, lock_) {}

    function setExtra(uint256 extra_) external {
        extra = extra_;
    }

    function generation() external pure returns (uint256) {
        return 2;
    }
}

abstract contract StratusTest is SwapTest {
    uint256 internal constant START = 1_800_000_000;
    uint256 internal constant PERIOD = 30 days;
    uint256 internal constant DELAY = 2 days;
    uint256 internal constant ONE = 1e6;
    uint256 internal constant BOOST = 5 * ONE;
    uint256 internal constant BUDGET = 3_000 ether;

    MockToken internal aether;
    AetherLock internal lock;
    MockDiamond internal diamond;
    AetherStratus internal implementation;
    AetherZephyr internal zephyr;

    address internal owner = address(0x0E);
    address internal funder = address(0xF00D);

    function deployStratus() internal {
        vm.warp(START);
        aether = new MockToken(0);
        lock = new AetherLock(address(aether));
        diamond = new MockDiamond(owner);
        implementation = new AetherStratus(address(diamond), address(aether), address(lock));
        zephyr = new AetherZephyr(address(diamond), address(implementation), DELAY);
        aether.mint(funder, 1_000_000 * BUDGET);
    }

    function program(address token, uint256 boost) internal returns (AetherStratus staking) {
        bytes memory data = abi.encodeCall(AetherStratus.open, (token, PERIOD, boost));
        staking = AetherStratus(address(new AetherStratusProxy(address(zephyr), data)));
        vm.prank(funder);
        aether.approve(address(staking), type(uint256).max);
    }

    function next() internal returns (NextStratus) {
        return new NextStratus(address(diamond), address(aether), address(lock));
    }

    function near(uint256 actual, uint256 expected, string memory what) internal pure {
        uint256 off = actual > expected ? actual - expected : expected - actual;
        require(off < 1e9, what);
    }
}
