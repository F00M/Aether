pragma solidity ^0.8.24;

import { AetherStratus } from "../src/stake/AetherStratus.sol";
import { AetherStratusProxy } from "../src/upgrade/AetherStratusProxy.sol";
import { AetherZephyr } from "../src/upgrade/AetherZephyr.sol";
import { MockContract, MockToken } from "./utils/Mocks.sol";
import { NextStratus, StratusTest } from "./utils/StratusTest.sol";

contract EmptyBeacon {
    address public implementation = address(0xBEEF);
}

contract Greedy {
    AetherStratus private immutable self;

    constructor() {
        self = AetherStratus(address(this));
    }

    function sweep(address token, address to) external {
        MockToken(token).transfer(to, MockToken(token).balanceOf(address(this)));
    }
}

contract AetherZephyrTest is StratusTest {
    MockToken private one;
    MockToken private two;
    AetherStratus private first;
    AetherStratus private second;
    address private bob = address(0xB0B);

    function setUp() public {
        deployStratus();
        one = new MockToken(0);
        two = new MockToken(0);
        first = program(address(one), BOOST);
        second = program(address(two), 0);
        address[2] memory accounts = [alice, bob];
        for (uint256 i; i < 2; i++) {
            one.mint(accounts[i], 1_000 * ONE);
            two.mint(accounts[i], 1_000 * ONE);
            aether.mint(accounts[i], 100 ether);
            vm.startPrank(accounts[i]);
            one.approve(address(first), type(uint256).max);
            two.approve(address(second), type(uint256).max);
            aether.approve(address(lock), type(uint256).max);
            vm.stopPrank();
        }
    }

    function test_oneUpgradeReachesEveryProgramAndKeepsEverything() public {
        vm.startPrank(funder);
        first.fund(BUDGET);
        second.fund(2 * BUDGET);
        vm.stopPrank();
        vm.startPrank(alice);
        lock.lock(10 ether);
        first.stake(100 * ONE);
        second.stake(70 * ONE);
        vm.stopPrank();
        vm.startPrank(bob);
        first.stake(100 * ONE);
        second.stake(30 * ONE);
        vm.stopPrank();
        vm.warp(START + 5 days);

        bytes32 before = _everything();
        NextStratus fresh = next();
        vm.startPrank(owner);
        zephyr.propose(address(fresh));
        vm.warp(START + 5 days + DELAY);
        bytes32 waiting = _everything();
        require(before != waiting, "time went on");
        zephyr.upgrade();
        vm.stopPrank();
        require(_everything() == waiting, "nothing moved");

        eq(NextStratus(address(first)).generation(), 2, "new code");
        eq(NextStratus(address(second)).generation(), 2, "in both");
        eq(NextStratus(address(first)).extra(), 0, "new storage starts empty");
        NextStratus(address(first)).setExtra(7);
        eq(NextStratus(address(second)).extra(), 0, "each its own");
        require(_everything() == waiting, "new storage is new");

        vm.expectRevert(AetherStratus.AlreadyOpen.selector);
        first.open(address(two), 1 days, 0);

        vm.warp(START + 30 days);
        near(first.earned(alice), BUDGET * 3 / 5, "boosted across the upgrade");
        near(first.earned(bob), BUDGET * 2 / 5, "the rest");
        vm.startPrank(alice);
        first.exit();
        second.exit();
        vm.stopPrank();
        vm.startPrank(bob);
        first.exit();
        second.exit();
        vm.stopPrank();
        eq(one.balanceOf(alice) + one.balanceOf(bob), 2_000 * ONE, "stakes back");
        eq(two.balanceOf(alice) + two.balanceOf(bob), 2_000 * ONE, "in both");
        require(aether.balanceOf(address(first)) < 1e9 && aether.balanceOf(address(second)) < 1e9, "paid out");
    }

    function test_everyoneCanLeaveBeforeAnUpgrade() public {
        vm.prank(funder);
        first.fund(BUDGET);
        vm.prank(alice);
        first.stake(100 * ONE);
        address greedy = address(new Greedy());
        vm.prank(owner);
        zephyr.propose(greedy);
        vm.expectRevert();
        Greedy(address(first)).sweep(address(one), mallory);
        vm.warp(START + DELAY - 1);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(AetherZephyr.TooEarly.selector, START + DELAY));
        zephyr.upgrade();
        vm.prank(alice);
        first.exit();
        eq(one.balanceOf(alice), 1_000 * ONE, "out in time");
        eq(one.balanceOf(address(first)), 0, "nothing to sweep");
    }

    function test_onlyTheOwner() public {
        address fresh = address(next());
        vm.startPrank(mallory);
        vm.expectRevert(AetherZephyr.NotOwner.selector);
        zephyr.propose(fresh);
        vm.stopPrank();
        vm.prank(owner);
        zephyr.propose(fresh);
        vm.warp(START + DELAY);
        vm.startPrank(mallory);
        vm.expectRevert(AetherZephyr.NotOwner.selector);
        zephyr.upgrade();
        vm.expectRevert(AetherZephyr.NotOwner.selector);
        zephyr.cancel();
        vm.stopPrank();

        diamond.hand(bob);
        vm.prank(owner);
        vm.expectRevert(AetherZephyr.NotOwner.selector);
        zephyr.upgrade();
        vm.prank(bob);
        zephyr.upgrade();
        eq(uint160(zephyr.implementation()), uint160(fresh), "the new owner");
    }

    function test_aProposalCanBeReplacedCancelledOrRunOut() public {
        address a = address(next());
        address b = address(next());
        vm.startPrank(owner);
        vm.expectRevert(AetherZephyr.NothingPending.selector);
        zephyr.upgrade();
        vm.expectRevert(AetherZephyr.NothingPending.selector);
        zephyr.cancel();

        zephyr.propose(a);
        vm.warp(START + DELAY - 1);
        zephyr.propose(b);
        eq(uint160(zephyr.pending()), uint160(b), "replaced");
        vm.warp(START + DELAY);
        vm.expectRevert(abi.encodeWithSelector(AetherZephyr.TooEarly.selector, START + 2 * DELAY - 1));
        zephyr.upgrade();
        zephyr.cancel();
        eq(uint160(zephyr.pending()) + zephyr.readyAt(), 0, "cleared");
        vm.warp(START + 3 * DELAY);
        vm.expectRevert(AetherZephyr.NothingPending.selector);
        zephyr.upgrade();

        zephyr.propose(a);
        uint256 ready = zephyr.readyAt();
        vm.warp(ready + zephyr.WINDOW() + 1);
        vm.expectRevert(AetherZephyr.TooLate.selector);
        zephyr.upgrade();
        vm.warp(ready + zephyr.WINDOW());
        zephyr.upgrade();
        eq(uint160(zephyr.implementation()), uint160(a), "at the last moment");
        vm.expectRevert(AetherZephyr.NothingPending.selector);
        zephyr.upgrade();
        vm.expectRevert(AetherZephyr.InvalidImplementation.selector);
        zephyr.propose(a);
        vm.stopPrank();
    }

    function test_refusesWhatCannotWork() public {
        address implementation_ = address(implementation);
        vm.expectRevert(AetherZephyr.InvalidAddress.selector);
        new AetherZephyr(address(0xBEEF), implementation_, DELAY);
        vm.expectRevert(AetherZephyr.InvalidImplementation.selector);
        new AetherZephyr(address(diamond), address(0xBEEF), DELAY);
        vm.expectRevert(AetherZephyr.InvalidDelay.selector);
        new AetherZephyr(address(diamond), implementation_, 0);
        vm.expectRevert(AetherZephyr.InvalidDelay.selector);
        new AetherZephyr(address(diamond), implementation_, 30 days + 1);
        vm.prank(owner);
        vm.expectRevert(AetherZephyr.InvalidImplementation.selector);
        zephyr.propose(address(0xBEEF));
        vm.prank(owner);
        vm.expectRevert(AetherZephyr.InvalidImplementation.selector);
        zephyr.propose(address(0));

        bytes memory data = abi.encodeCall(AetherStratus.open, (address(one), PERIOD, 0));
        vm.expectRevert(AetherStratusProxy.InvalidBeacon.selector);
        new AetherStratusProxy(address(0xBEEF), data);
        EmptyBeacon empty = new EmptyBeacon();
        vm.expectRevert(AetherStratusProxy.InvalidBeacon.selector);
        new AetherStratusProxy(address(empty), data);
        MockContract nothing = new MockContract();
        vm.expectRevert();
        new AetherStratusProxy(address(nothing), data);
        vm.expectRevert();
        new AetherStratusProxy(address(zephyr), "");
        vm.expectRevert(AetherStratus.InvalidPeriod.selector);
        new AetherStratusProxy(address(zephyr), abi.encodeCall(AetherStratus.open, (address(one), 0, 0)));
    }

    function test_explorersFindTheImplementation() public view {
        bytes32 slot = bytes32(uint256(keccak256("eip1967.proxy.beacon")) - 1);
        eq(uint256(vm.load(address(first), slot)), uint160(address(zephyr)), "beacon");
    }

    function test_takesNoEther() public {
        vm.deal(address(this), 1 ether);
        (bool ok, ) = address(first).call{ value: 1 }("");
        require(!ok, "plain");
        (ok, ) = address(first).call{ value: 1 }(abi.encodeCall(AetherStratus.claim, ()));
        require(!ok, "with a call");
    }

    function _everything() private view returns (bytes32) {
        return keccak256(abi.encode(_state(first), _state(second)));
    }

    function _state(AetherStratus staking) private view returns (bytes memory) {
        (uint256 perSecond, uint256 left, uint256 ends) = staking.program();
        (uint256 aliceWeight, ) = staking.weightOf(alice);
        (uint256 bobWeight, ) = staking.weightOf(bob);
        return abi.encode(
            abi.encode(address(staking.token()), staking.period(), staking.boostPerLock(), perSecond, left, ends),
            abi.encode(staking.totalStaked(), staking.totalWeight(), aliceWeight, bobWeight),
            abi.encode(staking.stakedOf(alice), staking.stakedOf(bob), staking.earned(alice), staking.earned(bob))
        );
    }
}
