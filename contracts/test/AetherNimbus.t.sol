pragma solidity ^0.8.24;

import { SafeTransferV2 } from "../src/diamond/libraries/LibAsset.sol";
import { AetherNimbus } from "../src/dividends/AetherNimbus.sol";
import { AetherLock } from "../src/lock/AetherLock.sol";
import { AetherUSD } from "../src/usd/AetherUSD.sol";
import { MockToken, MockUsdc } from "./utils/Mocks.sol";
import { SwapTest, Vm } from "./utils/SwapTest.sol";

contract AetherNimbusTest is SwapTest {
    uint256 private constant ONE = 1e6;
    uint256 private constant PERIOD = 1 hours;
    uint256 private constant START = 500_000 * PERIOD;
    uint256 private constant ALL = type(uint256).max;

    event Funded(address indexed account, uint256 indexed start, uint256 amount);
    event Claimed(address indexed account, uint256 amount);

    AetherUSD private ausd;
    MockToken private aether;
    AetherLock private lock;
    AetherNimbus private dividends;
    address private bob = address(0xB0B);
    address private funder = address(0xF00D);

    function setUp() public {
        vm.warp(START);
        MockUsdc usdc = new MockUsdc(0, 6);
        ausd = new AetherUSD(address(usdc));
        aether = new MockToken(0);
        lock = new AetherLock(address(aether));
        dividends = new AetherNimbus(address(ausd), address(lock), PERIOD);

        usdc.mint(address(this), 1_000_000 * ONE);
        usdc.approve(address(ausd), ALL);
        ausd.mint(funder, 1_000_000 * ONE);
        vm.prank(funder);
        ausd.approve(address(dividends), ALL);
        address[3] memory accounts = [alice, bob, mallory];
        for (uint256 i; i < accounts.length; i++) {
            aether.mint(accounts[i], 1_000_000 ether);
            vm.prank(accounts[i]);
            aether.approve(address(lock), ALL);
        }
    }

    function test_sharedByWhatWasLockedWhenThePeriodBegan() public {
        _lock(alice, 100 ether);
        _lock(bob, 300 ether);
        vm.warp(START + PERIOD + 10 minutes);
        _fund(400 * ONE);

        eq(ausd.balanceOf(address(dividends)), 400 * ONE, "held");
        eq(dividends.claimable(alice, ALL), 100 * ONE, "a quarter");
        eq(dividends.claimable(bob, ALL), 300 * ONE, "three quarters");
        eq(dividends.claimable(mallory, ALL), 0, "nothing locked");
        eq(_claim(alice), 100 * ONE, "claimed");
        eq(_claim(bob), 300 * ONE, "claimed too");
        eq(ausd.balanceOf(alice), 100 * ONE, "received");
        eq(ausd.balanceOf(bob), 300 * ONE, "received too");
        eq(ausd.balanceOf(address(dividends)), 0, "all paid out");
        eq(lock.lockedOf(alice), 100 ether, "the lock is untouched");

        eq(dividends.roundCount(), 1, "one round");
        (uint256 start, uint256 amount, uint256 totalLocked) = dividends.roundAt(0);
        eq(start, START + PERIOD, "start");
        eq(amount, 400 * ONE, "amount");
        eq(totalLocked, 400 ether, "total");
    }

    function test_lockingAfterThePeriodBeganCountsFromTheNextOne() public {
        _lock(alice, 100 ether);
        vm.warp(START + PERIOD);
        _lock(bob, 900 ether);
        vm.warp(START + PERIOD + 10 minutes);
        _fund(100 * ONE);
        vm.warp(START + 2 * PERIOD - 1);
        _fund(50 * ONE);
        eq(dividends.claimable(alice, ALL), 150 * ONE, "all of this period");
        eq(dividends.claimable(bob, ALL), 0, "too late for it");

        vm.warp(START + 2 * PERIOD);
        _fund(1_000 * ONE);
        eq(dividends.claimable(alice, ALL), 250 * ONE, "a tenth of the next");
        eq(dividends.claimable(bob, ALL), 900 * ONE, "the rest of it");
    }

    function test_lockedInTheLastSecondStillCounts() public {
        vm.warp(START + PERIOD - 1);
        _lock(alice, 100 ether);
        vm.warp(START + PERIOD);
        _fund(10 * ONE);
        eq(dividends.claimable(alice, ALL), 10 * ONE, "counted");
    }

    function test_unlockingStopsWithTheNextPeriod() public {
        _lock(alice, 100 ether);
        _lock(bob, 100 ether);
        vm.warp(START + PERIOD);
        vm.prank(alice);
        lock.requestUnlock(100 ether);
        _fund(100 * ONE);
        eq(dividends.claimable(alice, ALL), 50 * ONE, "was locked when it began");

        vm.warp(START + 2 * PERIOD);
        _fund(100 * ONE);
        eq(dividends.claimable(alice, ALL), 50 * ONE, "no more than that");
        eq(dividends.claimable(bob, ALL), 150 * ONE, "the rest is bob's");
        eq(_claim(alice), 50 * ONE, "still claimable");

        vm.prank(alice);
        lock.cancelUnlock();
        vm.warp(START + 3 * PERIOD);
        _fund(100 * ONE);
        eq(dividends.claimable(alice, ALL), 50 * ONE, "earning again");
    }

    function test_moreFundsAfterAClaimInTheSamePeriod() public {
        _lock(alice, 100 ether);
        _lock(bob, 100 ether);
        vm.warp(START + PERIOD);
        _fund(100 * ONE);
        eq(_claim(alice), 50 * ONE, "first");
        eq(dividends.claimable(alice, ALL), 0, "up to date");

        _fund(60 * ONE);
        eq(dividends.roundCount(), 1, "same round");
        eq(dividends.claimable(alice, ALL), 30 * ONE, "only what is new");
        eq(_claim(alice), 30 * ONE, "second");
        eq(_claim(bob), 80 * ONE, "both at once");
        eq(ausd.balanceOf(address(dividends)), 0, "all paid out");
    }

    function test_periodsWithoutFundsLeaveNoRound() public {
        _lock(alice, 100 ether);
        vm.warp(START + 5 * PERIOD);
        _fund(10 * ONE);
        vm.warp(START + 900 * PERIOD);
        _fund(20 * ONE);
        eq(dividends.roundCount(), 2, "two rounds");
        (uint256 start, uint256 amount, uint256 totalLocked) = dividends.lastRound();
        eq(start, START + 900 * PERIOD, "the last start");
        eq(amount, 20 * ONE, "the last amount");
        eq(totalLocked, 100 ether, "the last total");
        eq(_claim(alice), 30 * ONE, "both");
    }

    function test_claimingInSteps() public {
        _lock(alice, 1 ether);
        for (uint256 i = 1; i <= 7; i++) {
            vm.warp(START + i * PERIOD);
            _fund(i * ONE);
        }
        eq(dividends.claimable(alice, 0), 0, "no rounds");
        eq(dividends.claimable(alice, 3), 6 * ONE, "first three");
        eq(dividends.claimable(alice, 7), 28 * ONE, "all seven");
        eq(dividends.claimable(alice, ALL), 28 * ONE, "no limit");

        vm.startPrank(alice);
        eq(dividends.claim(3), 6 * ONE, "one to three");
        eq(dividends.claimable(alice, ALL), 22 * ONE, "left");
        vm.expectRevert(AetherNimbus.NothingToClaim.selector);
        dividends.claim(0);
        eq(dividends.claim(1), 4 * ONE, "one more");
        eq(dividends.claim(2), 11 * ONE, "two more");
        eq(dividends.claim(4), 7 * ONE, "the rest");
        vm.expectRevert(AetherNimbus.NothingToClaim.selector);
        dividends.claim(4);
        vm.stopPrank();
        eq(ausd.balanceOf(alice), 28 * ONE, "received");

        _fund(5 * ONE);
        vm.warp(START + 8 * PERIOD);
        _fund(8 * ONE);
        vm.startPrank(alice);
        eq(dividends.claim(1), 5 * ONE, "added to the round claimed before");
        eq(dividends.claim(1), 8 * ONE, "the new round");
        vm.stopPrank();
    }

    function test_nineHundredRoundsFitInOneClaim() public {
        uint256 time = START;
        for (uint256 i; i < 900; i++) {
            _lock(alice, 1 ether);
            time += PERIOD;
            vm.warp(time);
            _fund(ONE);
        }
        uint256 gas = gasleft();
        eq(_claim(alice), 900 * ONE, "all of them");
        require((gas - gasleft()) * 5 / 4 + 300_000 < 16_777_216, "too much for one transaction");
    }

    function test_nobodyLocked() public {
        vm.warp(START + PERIOD);
        vm.prank(funder);
        vm.expectRevert(AetherNimbus.NothingLocked.selector);
        dividends.fund(10 * ONE);
        _lock(alice, 1 ether);
        vm.prank(funder);
        vm.expectRevert(AetherNimbus.NothingLocked.selector);
        dividends.fund(10 * ONE);
        eq(ausd.balanceOf(funder), 1_000_000 * ONE, "kept by the funder");
        eq(dividends.roundCount(), 0, "no round");

        vm.warp(START + 2 * PERIOD);
        _fund(10 * ONE);
        eq(_claim(alice), 10 * ONE, "now it works");
    }

    function test_nothingToClaim() public {
        vm.prank(alice);
        vm.expectRevert(AetherNimbus.NothingToClaim.selector);
        dividends.claim(ALL);
        eq(dividends.claimable(alice, ALL), 0, "no rounds yet");
        (uint256 start, uint256 amount, uint256 totalLocked) = dividends.lastRound();
        eq(start + amount + totalLocked, 0, "no last round either");

        _lock(alice, 1 ether);
        vm.warp(START + PERIOD);
        _fund(10 * ONE);
        _claim(alice);
        vm.prank(alice);
        vm.expectRevert(AetherNimbus.NothingToClaim.selector);
        dividends.claim(ALL);

        eq(_claim(mallory), 0, "nothing for an outsider");
        vm.prank(mallory);
        vm.expectRevert(AetherNimbus.NothingToClaim.selector);
        dividends.claim(ALL);
        eq(ausd.balanceOf(mallory), 0, "still nothing");
    }

    function test_onlyRealFundsCount() public {
        _lock(alice, 1 ether);
        vm.warp(START + PERIOD);
        vm.startPrank(funder);
        vm.expectRevert(AetherNimbus.InvalidAmount.selector);
        dividends.fund(0);
        vm.expectRevert(AetherNimbus.InvalidAmount.selector);
        dividends.fund(uint256(type(uint128).max) + 1);
        vm.expectRevert(SafeTransferV2.TransferFailed.selector);
        dividends.fund(1_000_001 * ONE);
        vm.stopPrank();
        vm.prank(mallory);
        vm.expectRevert(SafeTransferV2.TransferFailed.selector);
        dividends.fund(ONE);
        eq(dividends.roundCount(), 0, "no round without funds");
        eq(dividends.claimable(alice, ALL), 0, "nothing owed");
    }

    function test_refusesABadSetup() public {
        vm.expectRevert(AetherNimbus.InvalidToken.selector);
        new AetherNimbus(address(1), address(lock), PERIOD);
        vm.expectRevert(AetherNimbus.InvalidLock.selector);
        new AetherNimbus(address(ausd), address(1), PERIOD);
        vm.expectRevert(AetherNimbus.InvalidPeriod.selector);
        new AetherNimbus(address(ausd), address(lock), 0);
        vm.expectRevert(AetherNimbus.InvalidPeriod.selector);
        new AetherNimbus(address(ausd), address(lock), 365 days + 1);
    }

    function test_events() public {
        _lock(alice, 1 ether);
        vm.warp(START + PERIOD + 7);
        vm.recordLogs();
        _fund(10 * ONE);
        Vm.Log memory funded = _logOf(Funded.selector);
        eq(uint256(funded.topics[1]), uint160(funder), "who funded");
        eq(uint256(funded.topics[2]), START + PERIOD, "which round");
        eq(abi.decode(funded.data, (uint256)), 10 * ONE, "how much");
        _claim(alice);
        Vm.Log memory claimed = _logOf(Claimed.selector);
        eq(uint256(claimed.topics[1]), uint160(alice), "who claimed");
        eq(abi.decode(claimed.data, (uint256)), 10 * ONE, "how much claimed");
    }

    function testFuzz_neverPaysMoreThanFunded(uint256 seed) public {
        address[3] memory accounts = [alice, bob, mallory];
        uint256 funded;
        uint256 paid;
        uint256 claims;
        uint256 rounds;
        uint256 time = START;
        _lock(alice, 1);
        for (uint256 i; i < 40; i++) {
            seed = uint256(keccak256(abi.encode(seed)));
            time += seed % 4 == 0 ? seed % (3 * PERIOD) : seed % 900;
            vm.warp(time);
            address account = accounts[(seed >> 8) % 3];
            uint256 amount = (seed >> 24) % 1e12 + 1;
            uint256 action = (seed >> 16) % 5;
            if (action == 0) {
                _lock(account, amount);
            } else if (action == 1) {
                uint256 locked = lock.lockedOf(account);
                if (locked > 1) {
                    vm.prank(account);
                    lock.requestUnlock(amount % (locked - 1) + 1);
                }
            } else if (action == 2) {
                uint256 owed = dividends.claimable(account, 2);
                vm.prank(account);
                try dividends.claim(2) returns (uint256 got) {
                    eq(got, owed, "paid as shown");
                    paid += got;
                    claims++;
                } catch {
                    eq(owed, 0, "nothing was owed");
                }
            } else if (lock.totalLockedAt(dividends.currentStart() - 1) > 0) {
                _fund(amount % 1e9 + 1);
                funded += amount % 1e9 + 1;
            }
            require(paid <= funded, "more than funded");
            eq(ausd.balanceOf(address(dividends)), funded - paid, "balance adds up");
        }
        rounds = dividends.roundCount();
        for (uint256 i; i < accounts.length; i++) {
            uint256 owed = dividends.claimable(accounts[i], ALL);
            if (rounds > 0 && owed > 0) eq(_claim(accounts[i]), owed, "the rest as shown");
            paid += owed;
            eq(dividends.claimable(accounts[i], ALL), 0, "settled");
        }
        require(paid <= funded, "more than funded at the end");
        require(funded - paid <= 3 * (rounds + claims), "only rounding stays behind");
    }

    function _lock(address account, uint256 amount) private {
        vm.prank(account);
        lock.lock(amount);
    }

    function _fund(uint256 amount) private {
        vm.prank(funder);
        dividends.fund(amount);
    }

    function _claim(address account) private returns (uint256 amount) {
        uint256 before = ausd.balanceOf(account);
        vm.prank(account);
        amount = dividends.claim(ALL);
        eq(ausd.balanceOf(account) - before, amount, "paid what it says");
    }

    function _logOf(bytes32 topic) private returns (Vm.Log memory found) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter == address(dividends) && logs[i].topics[0] == topic) return logs[i];
        }
        revert("event missing");
    }
}
