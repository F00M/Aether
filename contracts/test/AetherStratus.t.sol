pragma solidity ^0.8.24;

import { SafeTransferV2 } from "../src/diamond/libraries/LibAsset.sol";
import { AetherCumulus } from "../src/stake/AetherCumulus.sol";
import { AetherStratus } from "../src/stake/AetherStratus.sol";
import { AetherUSD } from "../src/usd/AetherUSD.sol";
import { MockToken, MockUsdc } from "./utils/Mocks.sol";
import { StratusTest } from "./utils/StratusTest.sol";

interface IHooked {
    function onToken() external;
}

contract HookedToken is MockToken(0) {
    function transfer(address to, uint256 amount) external override returns (bool) {
        _move(msg.sender, to, amount);
        _tell(to);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external override returns (bool) {
        _tell(from);
        _move(from, to, amount);
        _tell(from);
        return true;
    }

    function _tell(address account) private {
        if (account.code.length > 0) try IHooked(account).onToken() {} catch {}
    }
}

contract Thief {
    AetherStratus private staking;
    MockToken private token;
    bytes private payload;
    uint256 private back;
    uint256 public entered;

    constructor(AetherStratus staking_, MockToken token_) {
        staking = staking_;
        token = token_;
        token_.approve(address(staking_), type(uint256).max);
    }

    function arm(bytes calldata payload_, uint256 back_) external {
        payload = payload_;
        back = back_;
        entered = 0;
    }

    function run(bytes calldata data) external returns (bool ok) {
        (ok, ) = address(staking).call(data);
    }

    function onToken() external {
        if (msg.sender != address(token) || payload.length == 0) return;
        bytes memory data = payload;
        delete payload;
        (bool ok, ) = address(staking).call(data);
        if (ok) entered++;
        if (back > 0) token.transfer(address(staking), back);
    }
}

contract AetherStratusTest is StratusTest {
    uint256 private constant KEY = 0xA11CE;
    bytes32 private constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    AetherUSD private ausd;
    AetherStratus private staking;
    address private bob = address(0xB0B);
    address[3] private accounts;

    function setUp() public {
        deployStratus();
        MockUsdc usdc = new MockUsdc(0, 6);
        ausd = new AetherUSD(address(usdc));
        staking = program(address(ausd), BOOST);
        usdc.mint(address(this), 10_000 * ONE);
        usdc.approve(address(ausd), type(uint256).max);
        accounts = [alice, bob, mallory];
        for (uint256 i; i < accounts.length; i++) {
            ausd.mint(accounts[i], 1_000 * ONE);
            aether.mint(accounts[i], 1_000 ether);
            vm.startPrank(accounts[i]);
            ausd.approve(address(staking), type(uint256).max);
            aether.approve(address(staking), type(uint256).max);
            aether.approve(address(lock), type(uint256).max);
            vm.stopPrank();
        }
    }

    function test_lockingRaisesTheShare() public {
        _lock(alice, 10 ether);
        _stake(alice, 100 * ONE);
        _stake(bob, 100 * ONE);
        _weights(alice, 150 * ONE, 150 * ONE);
        _weights(bob, 100 * ONE, 100 * ONE);
        _fund(BUDGET);
        vm.warp(START + 10 days);
        near(staking.earned(alice), 600 ether, "three fifths");
        near(staking.earned(bob), 400 ether, "two fifths");
        eq(staking.totalStaked(), 200 * ONE, "stake is not inflated");

        vm.prank(alice);
        staking.exit();
        eq(ausd.balanceOf(alice), 1_000 * ONE, "only what was put in");
        eq(staking.totalWeight(), 100 * ONE, "weight gone with it");
        _weights(alice, 0, 0);
    }

    function test_neverMoreThanDouble() public {
        _lock(alice, 1_000 ether);
        _stake(alice, 100 * ONE);
        _weights(alice, 200 * ONE, 200 * ONE);
        _lock(bob, 20 ether);
        _stake(bob, 100 * ONE);
        _weights(bob, 200 * ONE, 200 * ONE);
        vm.prank(bob);
        staking.unstake(50 * ONE);
        _weights(bob, 100 * ONE, 100 * ONE);
    }

    function test_aLaterLockCountsFromTheNextTouch() public {
        _fund(BUDGET);
        _stake(alice, 100 * ONE);
        _stake(bob, 100 * ONE);
        vm.warp(START + 10 days);
        _lock(alice, 20 ether);
        _weights(alice, 100 * ONE, 200 * ONE);
        near(staking.earned(alice), 500 ether, "locking alone changes nothing");
        _refresh(alice);
        _weights(alice, 200 * ONE, 200 * ONE);
        near(staking.earned(alice), 500 ether, "nothing for the time before");
        vm.warp(START + 25 days);
        near(staking.earned(alice), 1_500 ether, "two thirds from then on");
        near(staking.earned(bob), 1_000 ether, "one third");
    }

    function test_anyoneCanEndABoostThatIsNoLongerBacked() public {
        _fund(BUDGET);
        _lock(mallory, 20 ether);
        _stake(mallory, 100 * ONE);
        vm.prank(mallory);
        lock.requestUnlock(20 ether);
        _stake(alice, 100 * ONE);
        _weights(mallory, 200 * ONE, 100 * ONE);
        vm.prank(alice);
        _refresh(mallory);
        _weights(mallory, 100 * ONE, 100 * ONE);
        vm.warp(START + 10 days);
        near(staking.earned(mallory), 500 ether, "an even share");
        near(staking.earned(alice), 500 ether, "an even share too");
    }

    function test_oneLockCannotBoostTwoAccounts() public {
        _lock(mallory, 20 ether);
        _stake(mallory, 100 * ONE);
        vm.prank(mallory);
        lock.requestUnlock(20 ether);
        vm.warp(START + 7 days);
        vm.startPrank(mallory);
        lock.withdraw();
        aether.transfer(bob, 20 ether);
        vm.stopPrank();
        _lock(bob, 20 ether);
        _stake(bob, 100 * ONE);
        address[] memory both = new address[](2);
        (both[0], both[1]) = (mallory, bob);
        staking.refresh(both);
        eq(staking.totalWeight(), 300 * ONE, "counted once");
    }

    function test_splittingAcrossAccountsGainsNothing() public {
        _lock(alice, 20 ether);
        _stake(alice, 200 * ONE);
        (uint256 whole, ) = staking.weightOf(alice);
        _lock(bob, 15 ether);
        _lock(mallory, 5 ether);
        _stake(bob, 60 * ONE);
        _stake(mallory, 140 * ONE);
        (uint256 one, ) = staking.weightOf(bob);
        (uint256 other, ) = staking.weightOf(mallory);
        require(one + other <= whole, "split is not better");
    }

    function test_claimingAndUnstakingUpdateTheBoostToo() public {
        _fund(BUDGET);
        _stake(alice, 100 * ONE);
        _lock(alice, 4 ether);
        vm.warp(START + 1 days);
        vm.prank(alice);
        staking.claim();
        _weights(alice, 120 * ONE, 120 * ONE);
        _lock(alice, 4 ether);
        vm.prank(alice);
        staking.unstake(10 * ONE);
        _weights(alice, 130 * ONE, 130 * ONE);
        near(staking.earned(alice), 0, "claimed");
    }

    function test_ownerSetsTheBoost() public {
        _fund(BUDGET);
        _lock(alice, 10 ether);
        _stake(alice, 100 * ONE);
        _stake(bob, 100 * ONE);
        vm.warp(START + 5 days);
        uint256 before = staking.earned(alice);
        vm.prank(owner);
        staking.setBoost(0);
        eq(staking.earned(alice), before, "earned stays");
        _weights(alice, 150 * ONE, 100 * ONE);
        _refresh(alice);
        near(staking.earned(alice), before, "still");
        vm.warp(START + 10 days);
        near(staking.earned(alice), before + 250 ether, "an even share from then on");

        vm.startPrank(owner);
        vm.expectRevert(AetherStratus.InvalidBoost.selector);
        staking.setBoost(uint256(type(uint128).max) + 1);
        diamond.hand(bob);
        vm.expectRevert(AetherStratus.NotOwner.selector);
        staking.setBoost(1);
        vm.stopPrank();
        vm.prank(bob);
        staking.setBoost(1);
        eq(staking.boostPerLock(), 1, "the new owner");
        vm.prank(mallory);
        vm.expectRevert(AetherStratus.NotOwner.selector);
        staking.setBoost(2);
    }

    function test_theHighestBoostNeverTrapsAStake() public {
        aether.mint(alice, 1e27);
        _lock(alice, 1e27);
        vm.prank(owner);
        staking.setBoost(type(uint128).max);
        _fund(BUDGET);
        _stake(alice, 1_000 * ONE);
        vm.warp(START + 40 days);
        vm.prank(alice);
        staking.exit();
        eq(ausd.balanceOf(alice), 1_000 * ONE, "all back");
    }

    function test_extremesNeverTrapAStake() public {
        MockToken huge = new MockToken(0);
        AetherStratus target = program(address(huge), type(uint128).max);
        aether.mint(funder, 1e27);
        huge.mint(alice, 1e36);
        huge.mint(mallory, 1);
        vm.prank(funder);
        target.fund(1e27);
        vm.startPrank(mallory);
        huge.approve(address(target), 1);
        target.stake(1);
        vm.stopPrank();
        vm.warp(START + PERIOD - 1);
        aether.mint(alice, 1e27);
        _lock(alice, 1e27);
        vm.startPrank(alice);
        huge.approve(address(target), type(uint256).max);
        target.stake(1e36);
        vm.warp(START + 2 * PERIOD);
        target.exit();
        vm.stopPrank();
        vm.prank(mallory);
        target.exit();
        eq(huge.balanceOf(alice), 1e36, "all back");
        eq(huge.balanceOf(mallory), 1, "that one too");
        require(aether.balanceOf(mallory) > 9e26, "and what it earned alone");
    }

    function test_leavingNeedsNothingFromTheLock() public {
        _fund(BUDGET);
        _lock(alice, 10 ether);
        _stake(alice, 100 * ONE);
        vm.warp(START + 10 days);
        vm.etch(address(lock), hex"fe");
        vm.prank(alice);
        staking.exit();
        eq(ausd.balanceOf(alice), 1_000 * ONE, "stake");
        near(aether.balanceOf(alice), 990 ether + 1_000 ether, "and rewards");
    }

    function test_opensOnceOnly() public {
        vm.startPrank(mallory);
        vm.expectRevert(AetherStratus.AlreadyOpen.selector);
        staking.open(address(aether), 1 days, 0);
        vm.expectRevert(AetherStratus.AlreadyOpen.selector);
        implementation.open(address(ausd), PERIOD, BOOST);
        vm.stopPrank();
        eq(uint160(address(staking.token())), uint160(address(ausd)), "token");
        eq(staking.period(), PERIOD, "period");
        eq(staking.boostPerLock(), BOOST, "boost");
        eq(uint160(address(implementation.token())), 0, "nothing behind the proxy");
    }

    function test_refusesWhatCannotWork() public {
        vm.expectRevert(AetherStratus.InvalidToken.selector);
        this.openWith(address(aether), PERIOD, 0);
        vm.expectRevert(AetherStratus.InvalidToken.selector);
        this.openWith(address(0xBEEF), PERIOD, 0);
        vm.expectRevert(AetherStratus.InvalidPeriod.selector);
        this.openWith(address(ausd), 0, 0);
        vm.expectRevert(AetherStratus.InvalidPeriod.selector);
        this.openWith(address(ausd), 365 days + 1, 0);
        vm.expectRevert(AetherStratus.InvalidBoost.selector);
        this.openWith(address(ausd), PERIOD, type(uint256).max);
        vm.expectRevert(AetherStratus.InvalidAddress.selector);
        new AetherStratus(address(0xBEEF), address(aether), address(lock));
        vm.expectRevert(AetherStratus.InvalidAddress.selector);
        new AetherStratus(address(diamond), address(aether), address(0xBEEF));
        vm.expectRevert(AetherStratus.InvalidToken.selector);
        new AetherStratus(address(diamond), address(0xBEEF), address(lock));

        vm.startPrank(alice);
        vm.expectRevert(AetherStratus.InvalidAmount.selector);
        staking.stake(0);
        vm.expectRevert(AetherStratus.InvalidAmount.selector);
        staking.unstake(0);
        vm.expectRevert(AetherStratus.InvalidAmount.selector);
        staking.unstake(1);
        vm.expectRevert(AetherStratus.InvalidAmount.selector);
        staking.exit();
        vm.expectRevert(AetherStratus.InvalidAmount.selector);
        staking.fund(0);
        vm.expectRevert(AetherStratus.NothingToClaim.selector);
        staking.claim();
        vm.expectRevert(SafeTransferV2.TransferFailed.selector);
        staking.stake(1_000 * ONE + 1);
        vm.stopPrank();
        _stake(bob, ONE);
        vm.prank(alice);
        vm.expectRevert(AetherStratus.InvalidAmount.selector);
        staking.unstake(1);
    }

    function openWith(address token, uint256 period, uint256 boost) external {
        AetherStratus(address(new Blank(address(implementation)))).open(token, period, boost);
    }

    function test_aTokenThatTaxesTransfersIsRefused() public {
        MockToken taxed = new MockToken(100);
        AetherStratus other = program(address(taxed), 0);
        taxed.mint(alice, 100);
        vm.startPrank(alice);
        taxed.approve(address(other), 100);
        vm.expectRevert(AetherStratus.InvalidToken.selector);
        other.stake(100);
        vm.stopPrank();
    }

    function test_fundingInAnyAmountNeverLowersTheRate() public {
        _fund(BUDGET);
        _stake(alice, ONE);
        vm.warp(START + 10 days);
        _fund(100 ether);
        (uint256 perSecond, uint256 left, uint256 ends) = staking.program();
        eq(perSecond, BUDGET / PERIOD, "same rate");
        near(left, 2_100 ether, "added");
        eq(ends, START + 31 days, "one more day");
        near(staking.earned(alice), 1_000 ether, "earned so far is kept");

        _fund(1_900 ether);
        (perSecond, left, ends) = staking.program();
        require(perSecond >= BUDGET / PERIOD, "at least the same");
        near(left, 4_000 ether, "added too");
        eq(ends, START + 40 days, "a whole period at most");
        vm.warp(START + 40 days);
        near(staking.earned(alice), 5_000 ether, "all of it");
    }

    function test_dustChangesNothing() public {
        _fund(BUDGET);
        _stake(alice, ONE);
        for (uint256 i = 1; i <= 200; i++) {
            vm.warp(START + i * 12);
            vm.prank(mallory);
            staking.fund(1);
        }
        (uint256 perSecond, uint256 left, uint256 ends) = staking.program();
        eq(perSecond, BUDGET / PERIOD, "same rate");
        eq(ends, START + PERIOD, "same end");
        near(left + staking.earned(alice), BUDGET, "nothing lost");
    }

    function test_dustAfterTheEndDoesNotHoldUpTheNextBudget() public {
        _fund(BUDGET);
        _stake(alice, ONE);
        vm.warp(START + 31 days);
        vm.prank(mallory);
        staking.fund(1);
        vm.warp(START + 32 days);
        _fund(BUDGET);
        (uint256 perSecond, , uint256 ends) = staking.program();
        eq(perSecond, BUDGET / PERIOD, "rate of the real budget");
        eq(ends, START + 62 days, "its own period");
    }

    function test_refreshingOthersCostsThemNothing() public {
        _fund(BUDGET);
        _stake(alice, 777 * ONE);
        _stake(bob, 333 * ONE);
        for (uint256 i = 1; i <= 500; i++) {
            vm.warp(START + i * 12);
            _refresh(alice);
        }
        near(staking.earned(alice), BUDGET * 6_000 / PERIOD * 777 / 1_110, "their full share");
        _refresh(address(0));
        _refresh(address(staking));
        eq(staking.totalWeight(), 1_110 * ONE, "strangers weigh nothing");
    }

    function test_inAndOutAtOnceEarnsNothing() public {
        _fund(BUDGET);
        _stake(alice, ONE);
        vm.warp(START + 1 days);
        vm.startPrank(mallory);
        lock.lock(200 ether);
        staking.stake(1_000 * ONE);
        staking.unstake(1_000 * ONE);
        eq(staking.earned(mallory), 0, "no time, no reward");
        vm.stopPrank();
        near(staking.earned(alice), 100 ether, "nobody lost any");
    }

    function test_waitsWhileNobodyStakes() public {
        _fund(BUDGET);
        vm.warp(START + 100 days);
        (, uint256 left, uint256 ends) = staking.program();
        near(left, BUDGET, "nothing spent");
        eq(ends, START + 130 days, "end moved");
        _stake(alice, ONE);
        vm.warp(START + 130 days);
        near(staking.earned(alice), BUDGET, "all of it");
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
        vm.prank(alice);
        staking.exit();
        eq(staking.totalStaked(), 0, "stake");
    }

    function test_reenteringTakesNothingExtra() public {
        HookedToken token = new HookedToken();
        AetherStratus target = program(address(token), BOOST);
        token.mint(alice, 1_000 * ONE);
        vm.startPrank(alice);
        token.approve(address(target), type(uint256).max);
        target.stake(1_000 * ONE);
        vm.stopPrank();
        vm.prank(funder);
        target.fund(BUDGET);

        bytes[5] memory payloads = [
            abi.encodeCall(AetherStratus.stake, (10 * ONE)),
            abi.encodeCall(AetherStratus.unstake, (10 * ONE)),
            abi.encodeCall(AetherStratus.claim, ()),
            abi.encodeCall(AetherStratus.exit, ()),
            abi.encodeCall(AetherStratus.fund, (1))
        ];
        bytes[4] memory calls = [
            abi.encodeCall(AetherStratus.stake, (100 * ONE)),
            abi.encodeCall(AetherStratus.unstake, (50 * ONE)),
            abi.encodeCall(AetherStratus.exit, ()),
            abi.encodeCall(AetherStratus.claim, ())
        ];
        uint256 time = START;
        uint256 entered;
        for (uint256 i; i < payloads.length; i++) {
            for (uint256 j; j < calls.length; j++) {
                for (uint256 k; k < 2; k++) {
                    entered += _attack(target, token, payloads[i], calls[j], k * 10 * ONE, time += 1 hours);
                }
            }
        }
        require(entered > 10, "the hook really got in");
        vm.warp(START + 60 days);
        vm.prank(alice);
        target.exit();
        eq(token.balanceOf(alice), 1_000 * ONE, "the honest stake is whole");
        eq(target.totalStaked(), 0, "nothing on the books");
        eq(target.totalWeight(), 0, "no weight on the books");
    }

    function _attack(
        AetherStratus target,
        HookedToken token,
        bytes memory payload,
        bytes memory data,
        uint256 back,
        uint256 time
    ) private returns (uint256 entered) {
        Thief thief = new Thief(target, token);
        token.mint(address(thief), 1_000 * ONE);
        thief.run(abi.encodeCall(AetherStratus.stake, (200 * ONE)));
        vm.warp(time);
        thief.arm(payload, back);
        thief.run(data);
        entered = thief.entered();
        thief.arm("", 0);
        uint256 left = target.stakedOf(address(thief));
        eq(token.balanceOf(address(target)), target.totalStaked() + _strays(target, token), "books match");
        if (left > 0) require(thief.run(abi.encodeCall(AetherStratus.unstake, (left))), "can leave");
        eq(target.stakedOf(address(thief)), 0, "left");
        require(token.balanceOf(address(thief)) <= 1_000 * ONE, "no more than it came with");
        require(token.balanceOf(address(target)) >= 1_000 * ONE, "the honest stake is there");
    }

    function _strays(AetherStratus target, HookedToken token) private view returns (uint256) {
        uint256 held = token.balanceOf(address(target));
        uint256 staked = target.totalStaked();
        require(held >= staked, "every stake is there");
        return held - staked;
    }

    function test_stakeInOneTransaction() public {
        address signer = vm.addr(KEY);
        ausd.mint(signer, 10 * ONE);
        bytes32 message = keccak256(abi.encode(PERMIT_TYPEHASH, signer, address(staking), 6 * ONE, 0, START));
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(KEY, keccak256(abi.encodePacked("\x19\x01", ausd.DOMAIN_SEPARATOR(), message)));
        vm.prank(mallory);
        vm.expectRevert(SafeTransferV2.TransferFailed.selector);
        staking.stakeWithPermit(1_001 * ONE, START, v, r, s);
        vm.prank(mallory);
        ausd.permit(signer, address(staking), 6 * ONE, START, v, r, s);
        vm.prank(signer);
        staking.stakeWithPermit(6 * ONE, START, v, r, s);
        eq(staking.stakedOf(signer), 6 * ONE, "even if someone sent the permit first");
    }

    function testFuzz_paysLikeThePlainContractWouldByWeight(uint256 seed) public {
        MockToken weights = new MockToken(0);
        AetherCumulus plain = new AetherCumulus(address(weights), address(aether), PERIOD);
        vm.prank(funder);
        aether.approve(address(plain), type(uint256).max);
        for (uint256 i; i < accounts.length; i++) {
            weights.mint(accounts[i], 1e30);
            vm.prank(accounts[i]);
            weights.approve(address(plain), type(uint256).max);
        }
        uint256 time = START;
        for (uint256 step; step < 40; step++) {
            uint256 roll = uint256(keccak256(abi.encode(seed, step)));
            address account = accounts[roll % 3];
            uint256 amount = (roll >> 8) % (1_000 * ONE);
            uint256 action = (roll >> 128) % 7;
            if (action == 0) {
                vm.prank(account);
                try staking.stake(amount) {} catch {}
            } else if (action == 1) {
                vm.prank(account);
                try staking.unstake(amount) {} catch {}
            } else if (action == 2) {
                vm.prank(account);
                try lock.lock((roll >> 136) % 150 ether) {} catch {}
            } else if (action == 3) {
                vm.prank(account);
                try lock.requestUnlock((roll >> 136) % 100 ether) {} catch {}
            } else if (action == 4) {
                _refresh(account);
            } else if (action == 5) {
                uint256 budget = (roll >> 136) % BUDGET;
                vm.prank(funder);
                try plain.fund(budget) {
                    _fund(budget);
                } catch {}
            } else {
                time += (roll >> 136) % 9 days;
                vm.warp(time);
            }
            for (uint256 i; i < accounts.length; i++) _mirror(plain, accounts[i]);
            eq(staking.totalWeight(), plain.totalStaked(), "same total");
            for (uint256 i; i < accounts.length; i++) {
                near(staking.earned(accounts[i]), plain.earned(accounts[i]), "same reward");
            }
        }
    }

    function _mirror(AetherCumulus plain, address account) private {
        (uint256 weight, ) = staking.weightOf(account);
        uint256 has = plain.stakedOf(account);
        vm.startPrank(account);
        if (weight > has) plain.stake(weight - has);
        if (weight < has) plain.unstake(has - weight);
        vm.stopPrank();
    }

    function _weights(address account, uint256 counted, uint256 current) private view {
        (uint256 has, uint256 could) = staking.weightOf(account);
        eq(has, counted, "counted weight");
        eq(could, current, "current weight");
    }

    function _refresh(address account) private {
        address[] memory list = new address[](1);
        list[0] = account;
        staking.refresh(list);
    }

    function _lock(address account, uint256 amount) private {
        vm.prank(account);
        lock.lock(amount);
    }

    function _fund(uint256 amount) private {
        vm.prank(funder);
        staking.fund(amount);
    }

    function _stake(address account, uint256 amount) private {
        vm.prank(account);
        staking.stake(amount);
    }
}

contract Blank {
    address private immutable target;

    constructor(address target_) {
        target = target_;
    }

    fallback() external {
        address to = target;
        assembly {
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), to, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            if iszero(ok) { revert(0, returndatasize()) }
            return(0, returndatasize())
        }
    }
}
