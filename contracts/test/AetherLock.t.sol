pragma solidity ^0.8.24;

import { AetherLock } from "../src/lock/AetherLock.sol";
import { SafeTransferV2 } from "../src/diamond/libraries/LibAsset.sol";
import { MockToken } from "./utils/Mocks.sol";
import { SwapTest } from "./utils/SwapTest.sol";

contract AetherLockTest is SwapTest {
    uint256 private constant ONE = 1 ether;
    uint256 private constant START = 1_800_000_000;

    MockToken private token;
    AetherLock private vault;

    function setUp() public {
        vm.warp(START);
        token = new MockToken(0);
        vault = new AetherLock(address(token));
        address[2] memory accounts = [alice, mallory];
        for (uint256 i; i < accounts.length; i++) {
            token.mint(accounts[i], 100 * ONE);
            vm.prank(accounts[i]);
            token.approve(address(vault), type(uint256).max);
        }
    }

    function test_lockCountsAndHoldsTheTokens() public {
        _lock(alice, 3 * ONE);
        _lock(alice, 2 * ONE);
        _lock(mallory, ONE);

        eq(vault.lockedOf(alice), 5 * ONE, "alice");
        eq(vault.lockedOf(mallory), ONE, "mallory");
        eq(vault.totalLocked(), 6 * ONE, "total");
        eq(token.balanceOf(address(vault)), 6 * ONE, "held");
        eq(token.balanceOf(alice), 95 * ONE, "wallet");
    }

    function test_unlockWaitsSevenDays() public {
        _lock(alice, 5 * ONE);
        vm.prank(alice);
        vault.requestUnlock(2 * ONE);

        eq(vault.lockedOf(alice), 3 * ONE, "stops counting at once");
        eq(vault.totalLocked(), 3 * ONE, "total");
        (uint256 amount, uint256 availableAt) = vault.unlockOf(alice);
        eq(amount, 2 * ONE, "unlocking");
        eq(availableAt, START + 7 days, "available at");

        vm.warp(START + 7 days - 1);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(AetherLock.StillLocked.selector, availableAt));
        vault.withdraw();

        vm.warp(START + 7 days);
        vm.prank(alice);
        vault.withdraw();
        eq(token.balanceOf(alice), 97 * ONE, "paid");
        eq(token.balanceOf(address(vault)), 3 * ONE, "rest stays");

        vm.prank(alice);
        vm.expectRevert(AetherLock.NothingUnlocking.selector);
        vault.withdraw();
    }

    function test_secondRequestRestartsTheWait() public {
        _lock(alice, 5 * ONE);
        vm.prank(alice);
        vault.requestUnlock(ONE);
        vm.warp(START + 6 days);
        vm.prank(alice);
        vault.requestUnlock(ONE);

        (uint256 amount, uint256 availableAt) = vault.unlockOf(alice);
        eq(amount, 2 * ONE, "merged");
        eq(availableAt, START + 13 days, "restarted");
        eq(token.balanceOf(alice), 95 * ONE, "nothing paid early");
    }

    function test_requestPaysOutWhatIsAlreadyReady() public {
        _lock(alice, 5 * ONE);
        vm.prank(alice);
        vault.requestUnlock(ONE);
        vm.warp(START + 8 days);
        vm.prank(alice);
        vault.requestUnlock(2 * ONE);

        eq(token.balanceOf(alice), 96 * ONE, "ready part paid");
        (uint256 amount, uint256 availableAt) = vault.unlockOf(alice);
        eq(amount, 2 * ONE, "only the new part waits");
        eq(availableAt, START + 15 days, "available at");
        eq(vault.lockedOf(alice), 2 * ONE, "locked");
    }

    function test_cancelLocksAgain() public {
        _lock(alice, 5 * ONE);
        vm.prank(alice);
        vault.requestUnlock(4 * ONE);
        vm.prank(alice);
        vault.cancelUnlock();

        eq(vault.lockedOf(alice), 5 * ONE, "locked");
        eq(vault.totalLocked(), 5 * ONE, "total");
        (uint256 amount, uint256 availableAt) = vault.unlockOf(alice);
        eq(amount + availableAt, 0, "nothing waiting");
        vm.prank(alice);
        vm.expectRevert(AetherLock.NothingUnlocking.selector);
        vault.cancelUnlock();
    }

    function test_nobodyReachesAnotherAccount() public {
        _lock(alice, 5 * ONE);
        vm.prank(alice);
        vault.requestUnlock(ONE);
        vm.warp(START + 30 days);

        vm.prank(mallory);
        vm.expectRevert(AetherLock.NothingUnlocking.selector);
        vault.withdraw();
        vm.prank(mallory);
        vm.expectRevert(AetherLock.InvalidAmount.selector);
        vault.requestUnlock(1);
        vm.prank(mallory);
        vm.expectRevert(AetherLock.NothingUnlocking.selector);
        vault.cancelUnlock();
    }

    function test_refusesBadAmounts() public {
        vm.prank(alice);
        vm.expectRevert(AetherLock.InvalidAmount.selector);
        vault.lock(0);
        vm.prank(alice);
        vm.expectRevert(AetherLock.InvalidAmount.selector);
        vault.lock(uint256(type(uint208).max) + 1);
        vm.prank(alice);
        vm.expectRevert(SafeTransferV2.TransferFailed.selector);
        vault.lock(101 * ONE);
        eq(vault.lockedOf(alice), 0, "nothing counted");

        _lock(alice, ONE);
        vm.prank(alice);
        vm.expectRevert(AetherLock.InvalidAmount.selector);
        vault.requestUnlock(0);
        vm.prank(alice);
        vm.expectRevert(AetherLock.InvalidAmount.selector);
        vault.requestUnlock(ONE + 1);

        vm.expectRevert(AetherLock.InvalidToken.selector);
        new AetherLock(address(0xBEEF));
    }

    function test_historyAnswersPastAmounts() public {
        _lock(alice, ONE);
        _lock(alice, ONE);
        vm.warp(START + 100);
        _lock(alice, 3 * ONE);
        _lock(mallory, 4 * ONE);
        vm.warp(START + 200);
        vm.prank(alice);
        vault.requestUnlock(4 * ONE);
        vm.warp(START + 300);

        eq(vault.lockedAt(alice, START - 1), 0, "before");
        eq(vault.lockedAt(alice, START), 2 * ONE, "first");
        eq(vault.lockedAt(alice, START + 99), 2 * ONE, "until the next");
        eq(vault.lockedAt(alice, START + 100), 5 * ONE, "second");
        eq(vault.lockedAt(alice, START + 250), ONE, "after the request");
        eq(vault.totalLockedAt(START + 99), 2 * ONE, "total first");
        eq(vault.totalLockedAt(START + 150), 9 * ONE, "total second");
        eq(vault.totalLockedAt(START + 299), 5 * ONE, "total third");
        vm.expectRevert(AetherLock.NotYetPast.selector);
        vault.lockedAt(alice, START + 300);
    }

    function testFuzz_everyTokenIsAccountedFor(uint256 seed) public {
        address[2] memory accounts = [alice, mallory];
        for (uint256 step; step < 24; step++) {
            uint256 roll = uint256(keccak256(abi.encode(seed, step)));
            address account = accounts[roll % 2];
            uint256 amount = (roll >> 8) % (30 * ONE) + 1;
            uint256 action = (roll >> 128) % 5;
            vm.prank(account);
            if (action == 0) try vault.lock(amount) {} catch {}
            else if (action == 1) try vault.requestUnlock(amount) {} catch {}
            else if (action == 2) try vault.cancelUnlock() {} catch {}
            else try vault.withdraw() {} catch {}
            if (action == 4) vm.warp(block.timestamp + (roll >> 160) % 9 days);

            uint256 owed;
            uint256 locked;
            for (uint256 i; i < accounts.length; i++) {
                (uint256 waiting, ) = vault.unlockOf(accounts[i]);
                uint256 mine = vault.lockedOf(accounts[i]);
                eq(token.balanceOf(accounts[i]) + waiting + mine, 100 * ONE, "account whole");
                owed += waiting + mine;
                locked += mine;
            }
            eq(token.balanceOf(address(vault)), owed, "vault covers everyone");
            eq(vault.totalLocked(), locked, "total");
        }
    }

    function _lock(address account, uint256 amount) private {
        vm.prank(account);
        vault.lock(amount);
    }
}
