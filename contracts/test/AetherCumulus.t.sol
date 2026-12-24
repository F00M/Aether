pragma solidity ^0.8.24;

import { SafeTransferV2 } from "../src/diamond/libraries/LibAsset.sol";
import { AetherCumulus } from "../src/stake/AetherCumulus.sol";
import { AetherUSD } from "../src/usd/AetherUSD.sol";
import { MockToken, MockUsdc } from "./utils/Mocks.sol";
import { SwapTest } from "./utils/SwapTest.sol";

contract AetherCumulusTest is SwapTest {
    uint256 private constant ONE = 1e6;
    uint256 private constant START = 1_800_000_000;
    uint256 private constant PERIOD = 30 days;
    uint256 private constant BUDGET = 3_000 ether;
    uint256 private constant KEY = 0xA11CE;
    bytes32 private constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    AetherUSD private ausd;
    MockToken private aether;
    AetherCumulus private staking;
    address private bob = address(0xB0B);
    address private funder = address(0xF00D);

    function setUp() public {
        vm.warp(START);
        MockUsdc usdc = new MockUsdc(0, 6);
        ausd = new AetherUSD(address(usdc));
        aether = new MockToken(0);
        staking = new AetherCumulus(address(ausd), address(aether), PERIOD);

        usdc.mint(address(this), 10_000 * ONE);
        usdc.approve(address(ausd), type(uint256).max);
        address[3] memory accounts = [alice, bob, mallory];
        for (uint256 i; i < accounts.length; i++) {
            ausd.mint(accounts[i], 1_000 * ONE);
            aether.mint(accounts[i], 100 ether);
            vm.startPrank(accounts[i]);
            ausd.approve(address(staking), type(uint256).max);
            aether.approve(address(staking), type(uint256).max);
            vm.stopPrank();
        }
        aether.mint(funder, 100 * BUDGET);
        vm.prank(funder);
        aether.approve(address(staking), type(uint256).max);
    }

    function test_oneStakerEarnsTheWholeBudget() public {
        _fund(BUDGET);
        _stake(alice, 100 * ONE);
        eq(ausd.balanceOf(alice), 900 * ONE, "staked");
        eq(ausd.balanceOf(address(staking)), 100 * ONE, "held");
        eq(staking.totalStaked(), 100 * ONE, "total");
        eq(staking.stakedOf(alice), 100 * ONE, "own");

        (uint256 perSecond, uint256 left, uint256 ends) = staking.program();
        eq(perSecond, BUDGET / PERIOD, "rate");
        near(left, BUDGET, "all of it left");
        eq(ends, START + PERIOD, "end");

        vm.warp(START + PERIOD / 3);
        near(staking.earned(alice), BUDGET / 3, "a third");
        (, left, ) = staking.program();
        near(left, BUDGET * 2 / 3, "two thirds left");

        vm.warp(START + PERIOD);
        near(staking.earned(alice), BUDGET, "everything");
        vm.warp(START + 2 * PERIOD);
        near(staking.earned(alice), BUDGET, "and no more");
        (perSecond, left, ends) = staking.program();
        eq(perSecond, 0, "over");
        eq(left, 0, "nothing left");
        eq(ends, START + PERIOD, "ended when it said");

        uint256 owed = staking.earned(alice);
        vm.startPrank(alice);
        staking.claim();
        eq(aether.balanceOf(alice), 100 ether + owed, "paid");
        eq(staking.earned(alice), 0, "paid once");
        vm.expectRevert(AetherCumulus.NothingToClaim.selector);
        staking.claim();
        staking.unstake(100 * ONE);
        vm.stopPrank();
        eq(ausd.balanceOf(alice), 1_000 * ONE, "stake back");
    }

    function test_sharedByAmountAndTime() public {
        _fund(BUDGET);
        _stake(alice, 100 * ONE);
        vm.warp(START + 10 days);
        _stake(bob, 300 * ONE);
        eq(staking.earned(bob), 0, "nothing from before");
        vm.warp(START + 20 days);
        near(staking.earned(alice), 1_250 ether, "alone, then a quarter");
        near(staking.earned(bob), 750 ether, "three quarters");

        vm.prank(alice);
        staking.unstake(100 * ONE);
        near(staking.earned(alice), 1_250 ether, "kept after leaving");
        vm.warp(START + 30 days);
        near(staking.earned(alice), 1_250 ether, "no longer earning");
        near(staking.earned(bob), 1_750 ether, "the rest");
    }

    function test_addingMoreKeepsWhatWasEarned() public {
        _fund(BUDGET);
        _stake(alice, 10 * ONE);
        _stake(bob, 10 * ONE);
        vm.warp(START + 10 days);
        _stake(alice, 20 * ONE);
        near(staking.earned(alice), 500 ether, "unchanged by adding");
        vm.warp(START + 20 days);
        near(staking.earned(alice), 1_250 ether, "three quarters from then on");
        vm.prank(alice);
        staking.unstake(25 * ONE);
        near(staking.earned(alice), 1_250 ether, "unchanged by taking");
        vm.warp(START + 30 days);
        uint256 third = BUDGET / 9;
        near(staking.earned(alice), 1_250 ether + third, "a third");
        near(staking.earned(bob), 750 ether + 2 * third, "two thirds");
    }

    function test_waitsWhileNobodyStakes() public {
        _fund(BUDGET);
        vm.warp(START + 100 days);
        (uint256 perSecond, uint256 left, uint256 ends) = staking.program();
        eq(perSecond, BUDGET / PERIOD, "rate kept");
        near(left, BUDGET, "nothing spent");
        eq(ends, START + 130 days, "end moved");

        _stake(alice, ONE);
        vm.warp(START + 110 days);
        vm.prank(alice);
        staking.unstake(ONE);
        vm.warp(START + 200 days);
        near(staking.earned(alice), BUDGET / 3, "a third");
        _stake(bob, ONE);
        eq(staking.earned(bob), 0, "nothing for the wait");
        (, left, ends) = staking.program();
        near(left, BUDGET * 2 / 3, "two thirds left");
        eq(ends, START + 220 days, "twenty days left");
        vm.warp(START + 400 days);
        near(staking.earned(bob), BUDGET * 2 / 3, "the rest");
        eq(aether.balanceOf(address(staking)), BUDGET, "nothing paid yet");
    }

    function test_fundingNeverLowersTheRate() public {
        _fund(BUDGET);
        _stake(alice, ONE);
        vm.warp(START + 10 days);
        vm.startPrank(mallory);
        vm.expectRevert(AetherCumulus.RateWouldDrop.selector);
        staking.fund(1);
        vm.expectRevert(AetherCumulus.RateWouldDrop.selector);
        staking.fund(100 ether);
        vm.stopPrank();
        vm.prank(funder);
        vm.expectRevert(AetherCumulus.RateWouldDrop.selector);
        staking.fund(999 ether);

        _fund(1_000 ether + 1);
        (uint256 perSecond, uint256 left, uint256 ends) = staking.program();
        eq(perSecond, BUDGET / PERIOD, "same rate");
        near(left, BUDGET, "full again");
        eq(ends, START + 40 days, "a new period");
        near(staking.earned(alice), 1_000 ether, "earned so far is kept");

        _fund(BUDGET);
        (perSecond, , ) = staking.program();
        near(perSecond * PERIOD, 2 * BUDGET, "twice the rate");
        vm.warp(START + 40 days);
        near(staking.earned(alice), 7_000 ether, "all three");
    }

    function test_dustCannotHoldUpTheNextBudget() public {
        vm.prank(mallory);
        staking.fund(1);
        _stake(alice, ONE);
        vm.warp(START + 1 days);
        _fund(BUDGET);
        (uint256 perSecond, , uint256 ends) = staking.program();
        eq(perSecond, BUDGET / PERIOD, "rate of the real budget");
        eq(ends, START + 31 days, "its own period");
        vm.warp(START + 31 days);
        near(staking.earned(alice), BUDGET, "all of it");
    }

    function test_aNewBudgetAfterTheEnd() public {
        _fund(BUDGET);
        _stake(alice, ONE);
        vm.warp(START + 50 days);
        near(staking.earned(alice), BUDGET, "first");
        vm.prank(mallory);
        staking.fund(3 ether);
        near(staking.earned(alice), BUDGET, "nothing for the gap");
        vm.warp(START + 65 days);
        near(staking.earned(alice), BUDGET + 1.5 ether, "half of the second");
    }

    function test_noTimeNoReward() public {
        _fund(BUDGET);
        _stake(alice, ONE);
        vm.warp(START + 1 days);
        vm.startPrank(mallory);
        staking.stake(1_000 * ONE);
        staking.unstake(1_000 * ONE);
        eq(staking.earned(mallory), 0, "in and out at once");
        vm.stopPrank();
        near(staking.earned(alice), 100 ether, "nobody lost any");
    }

    function test_exitTakesEverything() public {
        _fund(BUDGET);
        _stake(alice, 100 * ONE);
        _stake(bob, 100 * ONE);
        vm.warp(START + 3 days);
        vm.prank(alice);
        staking.exit();
        eq(ausd.balanceOf(alice), 1_000 * ONE, "stake");
        near(aether.balanceOf(alice), 250 ether, "reward");
        eq(staking.stakedOf(alice), 0, "gone");
        vm.prank(alice);
        vm.expectRevert(AetherCumulus.InvalidAmount.selector);
        staking.exit();

        _stake(mallory, ONE);
        vm.prank(mallory);
        staking.exit();
        eq(ausd.balanceOf(mallory), 1_000 * ONE, "with nothing earned");
        eq(staking.totalStaked(), 100 * ONE, "the others stay");
    }

    function test_onlyOnesOwn() public {
        _fund(BUDGET);
        _stake(alice, 100 * ONE);
        vm.warp(START + 1 days);
        vm.startPrank(mallory);
        vm.expectRevert(AetherCumulus.InvalidAmount.selector);
        staking.unstake(1);
        vm.expectRevert(AetherCumulus.NothingToClaim.selector);
        staking.claim();
        staking.stake(ONE);
        vm.expectRevert(AetherCumulus.InvalidAmount.selector);
        staking.unstake(ONE + 1);
        vm.stopPrank();
        vm.prank(alice);
        vm.expectRevert(AetherCumulus.InvalidAmount.selector);
        staking.unstake(100 * ONE + 1);
    }

    function test_refusesWhatCannotWork() public {
        vm.startPrank(alice);
        vm.expectRevert(AetherCumulus.InvalidAmount.selector);
        staking.stake(0);
        vm.expectRevert(AetherCumulus.InvalidAmount.selector);
        staking.unstake(0);
        vm.expectRevert(AetherCumulus.InvalidAmount.selector);
        staking.fund(0);
        vm.expectRevert(SafeTransferV2.TransferFailed.selector);
        staking.stake(1_000 * ONE + 1);
        vm.expectRevert(SafeTransferV2.TransferFailed.selector);
        staking.fund(100 ether + 1);
        vm.stopPrank();
        eq(staking.totalStaked(), 0, "nothing staked");
        (, uint256 left, ) = staking.program();
        eq(left, 0, "nothing funded");

        vm.expectRevert(AetherCumulus.InvalidToken.selector);
        new AetherCumulus(address(ausd), address(ausd), PERIOD);
        vm.expectRevert(AetherCumulus.InvalidToken.selector);
        new AetherCumulus(address(0xBEEF), address(aether), PERIOD);
        vm.expectRevert(AetherCumulus.InvalidToken.selector);
        new AetherCumulus(address(ausd), address(0xBEEF), PERIOD);
        vm.expectRevert(AetherCumulus.InvalidPeriod.selector);
        new AetherCumulus(address(ausd), address(aether), 0);
        vm.expectRevert(AetherCumulus.InvalidPeriod.selector);
        new AetherCumulus(address(ausd), address(aether), 365 days + 1);
    }

    function test_stakeInOneTransaction() public {
        address owner = vm.addr(KEY);
        ausd.mint(owner, 10 * ONE);
        (uint8 v, bytes32 r, bytes32 s) = _signPermit(owner, 6 * ONE);
        vm.prank(owner);
        staking.stakeWithPermit(6 * ONE, START, v, r, s);
        eq(staking.stakedOf(owner), 6 * ONE, "approved and staked at once");
        vm.prank(owner);
        vm.expectRevert(SafeTransferV2.TransferFailed.selector);
        staking.stakeWithPermit(4 * ONE, START, v, r, s);

        (v, r, s) = _signPermit(owner, 4 * ONE);
        vm.prank(mallory);
        ausd.permit(owner, address(staking), 4 * ONE, START, v, r, s);
        vm.prank(mallory);
        staking.stakeWithPermit(ONE, START, v, r, s);
        eq(staking.stakedOf(mallory), ONE, "pays with their own");
        vm.prank(owner);
        staking.stakeWithPermit(4 * ONE, START, v, r, s);
        eq(staking.stakedOf(owner), 10 * ONE, "someone else sent the permit first");
    }

    function test_strayTokensChangeNothing() public {
        _fund(BUDGET);
        _stake(alice, ONE);
        vm.startPrank(mallory);
        ausd.transfer(address(staking), 50 * ONE);
        aether.transfer(address(staking), 50 ether);
        vm.stopPrank();
        vm.warp(START + PERIOD);
        near(staking.earned(alice), BUDGET, "the budget and no more");
        eq(staking.totalStaked(), ONE, "stake");
    }

    function testFuzz_everythingIsCovered(uint256 seed) public {
        address[3] memory accounts = [alice, bob, mallory];
        uint256 funded;
        uint256 time = START;
        for (uint256 step; step < 40; step++) {
            uint256 roll = uint256(keccak256(abi.encode(seed, step)));
            address account = accounts[roll % 3];
            uint256 amount = (roll >> 8) % (1_200 * ONE);
            uint256 action = (roll >> 128) % 7;
            uint256 earnedBefore = staking.earned(account);
            if (action < 2) {
                vm.prank(account);
                try staking.stake(amount) {
                    eq(staking.earned(account), earnedBefore, "staking earns nothing");
                } catch {}
            } else if (action == 2) {
                vm.prank(account);
                try staking.unstake(amount) {
                    eq(staking.earned(account), earnedBefore, "unstaking costs nothing");
                } catch {}
            } else if (action == 3) {
                vm.prank(account);
                try staking.claim() {} catch {}
            } else if (action == 4) {
                vm.prank(account);
                try staking.exit() {} catch {}
            } else if (action == 5) {
                uint256 budget = (roll >> 136) % BUDGET;
                (uint256 rateBefore, uint256 leftBefore, ) = staking.program();
                vm.prank(funder);
                try staking.fund(budget) {
                    funded += budget;
                    (uint256 rateAfter, uint256 leftAfter, uint256 ends) = staking.program();
                    require(rateAfter >= rateBefore, "rate never drops");
                    near(leftAfter, leftBefore + budget, "all of it added");
                    eq(ends, time + PERIOD, "a full period");
                } catch {}
            } else {
                time += (roll >> 136) % 12 days;
                vm.warp(time);
            }
            _covered(accounts, funded);
        }
        vm.warp(time + 2 * 365 days);
        uint256 waiting;
        if (staking.totalStaked() == 0) (, waiting, ) = staking.program();
        for (uint256 i; i < accounts.length; i++) {
            if (staking.stakedOf(accounts[i]) > 0) {
                vm.prank(accounts[i]);
                staking.exit();
            } else if (staking.earned(accounts[i]) > 0) {
                vm.prank(accounts[i]);
                staking.claim();
            }
            eq(ausd.balanceOf(accounts[i]), 1_000 * ONE, "every stake comes back");
        }
        eq(ausd.balanceOf(address(staking)), 0, "no stake left");
        require(aether.balanceOf(address(staking)) >= waiting, "what waits is there");
        require(aether.balanceOf(address(staking)) - waiting < 1e9, "only dust stays");
    }

    function _covered(address[3] memory accounts, uint256 funded) private view {
        (, uint256 left, ) = staking.program();
        uint256 promised = left;
        uint256 staked;
        uint256 received;
        for (uint256 i; i < accounts.length; i++) {
            promised += staking.earned(accounts[i]);
            staked += staking.stakedOf(accounts[i]);
            received += aether.balanceOf(accounts[i]) - 100 ether;
        }
        eq(staking.totalStaked(), staked, "total is what everyone staked");
        eq(ausd.balanceOf(address(staking)), staked, "every stake is there");
        require(promised <= aether.balanceOf(address(staking)), "every reward is there");
        near(promised + received, funded, "nothing is lost");
    }

    function near(uint256 actual, uint256 expected, string memory what) private pure {
        uint256 off = actual > expected ? actual - expected : expected - actual;
        require(off < 1e9, what);
    }

    function _fund(uint256 amount) private {
        vm.prank(funder);
        staking.fund(amount);
    }

    function _stake(address account, uint256 amount) private {
        vm.prank(account);
        staking.stake(amount);
    }

    function _signPermit(address owner, uint256 value) private view returns (uint8 v, bytes32 r, bytes32 s) {
        bytes32 message = keccak256(
            abi.encode(PERMIT_TYPEHASH, owner, address(staking), value, ausd.nonces(owner), START)
        );
        return vm.sign(KEY, keccak256(abi.encodePacked("\x19\x01", ausd.DOMAIN_SEPARATOR(), message)));
    }
}
