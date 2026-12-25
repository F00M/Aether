pragma solidity ^0.8.24;

import { AetherLock } from "../src/lock/AetherLock.sol";
import { AetherStratus } from "../src/stake/AetherStratus.sol";
import { AetherZephyr } from "../src/upgrade/AetherZephyr.sol";
import { MockToken } from "./utils/Mocks.sol";
import { NextStratus, StratusTest } from "./utils/StratusTest.sol";
import { Vm } from "./utils/SwapTest.sol";

contract Crowd {
    Vm private constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    AetherStratus public immutable staking;
    MockToken private immutable token;
    MockToken private immutable aether;
    AetherLock private immutable lock;
    AetherZephyr private immutable zephyr;
    address private immutable owner;
    address private immutable diamond;
    address private immutable funder;

    address[4] public accounts = [address(0xA1), address(0xB2), address(0xC3), address(0xD4)];
    uint256 public funded;
    uint256 public paid;
    uint256 public time;
    uint256 public upgrades;

    constructor(AetherStratus staking_, MockToken token_, address[6] memory all) {
        staking = staking_;
        token = token_;
        aether = MockToken(all[0]);
        lock = AetherLock(all[1]);
        zephyr = AetherZephyr(all[2]);
        owner = all[3];
        diamond = all[4];
        funder = all[5];
        time = block.timestamp;
    }

    modifier later(uint256 seconds_) {
        time += seconds_ % 2 days;
        vm.warp(time);
        _;
    }

    function stake(uint256 who, uint256 amount, uint256 seconds_) external later(seconds_) {
        address account = accounts[who % 4];
        amount = _within(amount, token.balanceOf(account));
        if (amount == 0) return;
        uint256 earned = staking.earned(account);
        vm.prank(account);
        staking.stake(amount);
        require(staking.earned(account) == earned, "staking changed what was earned");
    }

    function unstake(uint256 who, uint256 amount, uint256 seconds_) external later(seconds_) {
        address account = accounts[who % 4];
        amount = _within(amount, staking.stakedOf(account));
        if (amount == 0) return;
        uint256 earned = staking.earned(account);
        uint256 held = token.balanceOf(account);
        vm.prank(account);
        staking.unstake(amount);
        require(staking.earned(account) == earned, "unstaking changed what was earned");
        require(token.balanceOf(account) == held + amount, "unstaking paid something else");
    }

    function claim(uint256 who, uint256 seconds_) external later(seconds_) {
        address account = accounts[who % 4];
        uint256 earned = staking.earned(account);
        if (earned == 0) return;
        uint256 held = aether.balanceOf(account);
        vm.prank(account);
        staking.claim();
        require(aether.balanceOf(account) == held + earned, "claim paid something else");
        paid += earned;
    }

    function fund(uint256 amount, uint256 seconds_) external later(seconds_) {
        amount = _within(amount, 5_000 ether);
        if (amount == 0) return;
        (uint256 rate, uint256 left, ) = staking.program();
        vm.prank(funder);
        staking.fund(amount);
        funded += amount;
        (uint256 rateAfter, uint256 leftAfter, uint256 ends) = staking.program();
        require(rateAfter >= rate, "rate dropped");
        require(leftAfter + 1e9 > left + amount && leftAfter <= left + amount + 1, "budget not added");
        require(ends <= time + staking.period(), "longer than a period");
    }

    function lockUp(uint256 who, uint256 amount, uint256 seconds_) external later(seconds_) {
        address account = accounts[who % 4];
        amount = _within(amount, aether.balanceOf(account) / 4);
        if (amount == 0) return;
        vm.prank(account);
        lock.lock(amount);
    }

    function unlock(uint256 who, uint256 amount, uint256 seconds_) external later(seconds_) {
        address account = accounts[who % 4];
        amount = _within(amount, lock.lockedOf(account));
        if (amount == 0) return;
        vm.prank(account);
        lock.requestUnlock(amount);
    }

    function refresh(uint256 who, uint256 seconds_) external later(seconds_) {
        address account = accounts[who % 4];
        uint256 earned = staking.earned(account);
        address[] memory list = new address[](2);
        (list[0], list[1]) = (account, account);
        staking.refresh(list);
        (uint256 counted, uint256 current) = staking.weightOf(account);
        require(counted == current, "still out of date");
        require(staking.earned(account) == earned, "refresh changed what was earned");
    }

    function setBoost(uint256 boost, uint256 seconds_) external later(seconds_) {
        vm.prank(owner);
        staking.setBoost(boost % 1e8);
    }

    function upgrade(uint256 seconds_) external later(seconds_) {
        if (upgrades == 3) return;
        NextStratus fresh = new NextStratus(diamond, address(aether), address(lock));
        vm.prank(owner);
        zephyr.propose(address(fresh));
        time = zephyr.readyAt();
        vm.warp(time);
        vm.prank(owner);
        zephyr.upgrade();
        upgrades++;
    }

    function _within(uint256 value, uint256 most) private pure returns (uint256) {
        return most == type(uint256).max ? value : value % (most + 1);
    }
}

contract AetherStratusInvariantTest is StratusTest {
    MockToken private token;
    AetherStratus private staking;
    Crowd private crowd;

    function setUp() public {
        deployStratus();
        token = new MockToken(0);
        staking = program(address(token), BOOST);
        crowd = new Crowd(
            staking,
            token,
            [address(aether), address(lock), address(zephyr), owner, address(diamond), funder]
        );
        for (uint256 i; i < 4; i++) {
            address account = crowd.accounts(i);
            token.mint(account, 1_000 * ONE);
            aether.mint(account, 1_000 ether);
            vm.startPrank(account);
            token.approve(address(staking), type(uint256).max);
            aether.approve(address(lock), type(uint256).max);
            vm.stopPrank();
        }
    }

    function targetContracts() public view returns (address[] memory targets) {
        targets = new address[](1);
        targets[0] = address(crowd);
    }

    function invariant_everyStakeIsThere() public view {
        uint256 staked;
        uint256 weight;
        for (uint256 i; i < 4; i++) {
            address account = crowd.accounts(i);
            uint256 own = staking.stakedOf(account);
            (uint256 counted, ) = staking.weightOf(account);
            require(counted >= own && counted <= 2 * own, "weight between one and two");
            staked += own;
            weight += counted;
        }
        eq(staking.totalStaked(), staked, "total staked");
        eq(staking.totalWeight(), weight, "total weight");
        eq(token.balanceOf(address(staking)), staked, "held");
    }

    function invariant_everyRewardIsThere() public view {
        (, uint256 left, ) = staking.program();
        uint256 promised = left;
        for (uint256 i; i < 4; i++) promised += staking.earned(crowd.accounts(i));
        require(promised <= aether.balanceOf(address(staking)), "more promised than held");
        eq(aether.balanceOf(address(staking)) + crowd.paid(), crowd.funded(), "paid out only what was claimed");
        near(promised + crowd.paid(), crowd.funded(), "nothing is lost");
    }

    function afterInvariant() public {
        vm.warp(crowd.time() + 365 days);
        for (uint256 i; i < 4; i++) {
            address account = crowd.accounts(i);
            if (staking.earned(account) > 0) {
                vm.prank(account);
                staking.claim();
            }
            uint256 staked = staking.stakedOf(account);
            if (staked > 0) {
                vm.prank(account);
                staking.unstake(staked);
            }
            eq(token.balanceOf(account), 1_000 * ONE, "every stake comes back");
        }
        (, uint256 waiting, ) = staking.program();
        near(aether.balanceOf(address(staking)), waiting, "every reward is paid");
        eq(token.balanceOf(address(staking)), 0, "none left");
        eq(staking.totalWeight(), 0, "no weight left");
    }
}
