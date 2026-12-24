pragma solidity ^0.8.24;

import { Aether } from "../src/diamond/Aether.sol";
import { AetherSwapFacet } from "../src/diamond/facets/AetherSwapFacet.sol";
import { ConfigFacet } from "../src/diamond/facets/ConfigFacet.sol";
import { DiamondCutFacet } from "../src/diamond/facets/DiamondCutFacet.sol";
import { OwnershipFacet } from "../src/diamond/facets/OwnershipFacet.sol";
import { PoolCallbackFacet } from "../src/diamond/facets/PoolCallbackFacet.sol";
import { AetherInit } from "../src/diamond/init/AetherInit.sol";
import { IDiamondCut } from "../src/diamond/interfaces/IDiamond.sol";
import { LibAetherUsd } from "../src/diamond/libraries/LibAetherUsd.sol";
import { LibPoolSwap } from "../src/diamond/libraries/LibPoolSwap.sol";
import { AetherNimbus } from "../src/dividends/AetherNimbus.sol";
import { AetherCirrus } from "../src/fees/AetherCirrus.sol";
import { AetherLock } from "../src/lock/AetherLock.sol";
import { AetherUSD } from "../src/usd/AetherUSD.sol";
import { MockContract, MockToken, MockUsdc, MockV3Pool, MockWeth, ReentrantToken } from "./utils/Mocks.sol";
import { SwapTest, Vm } from "./utils/SwapTest.sol";

contract StubbornToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function burn(address from, uint256 amount) external {
        balanceOf[from] -= amount;
    }

    function approve(address spender, uint256 amount) external {
        require(amount == 0 || allowance[msg.sender][spender] == 0, "approve from zero");
        allowance[msg.sender][spender] = amount;
    }

    function transfer(address to, uint256 amount) external {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
    }

    function transferFrom(address from, address to, uint256 amount) external {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
    }
}

contract RefusingToken is MockToken(0) {
    function approve(address, uint256) external pure override returns (bool) {
        return false;
    }
}

interface IPoolCaller {
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external;
}

contract PricedPool {
    MockToken private tokenIn;
    MockToken private tokenOut;
    uint256 private bps;

    function setUp(address tokenIn_, address tokenOut_, uint256 bps_) external {
        (tokenIn, tokenOut, bps) = (MockToken(tokenIn_), MockToken(tokenOut_), bps_);
    }

    function swap(address to, bool zeroForOne, int256 amount, uint160, bytes calldata data)
        external
        returns (int256 amount0, int256 amount1)
    {
        int256 out = amount * int256(bps) / 10_000;
        tokenOut.transfer(to, uint256(out));
        (amount0, amount1) = zeroForOne ? (amount, -out) : (-out, amount);
        IPoolCaller(msg.sender).uniswapV3SwapCallback(amount0, amount1, data);
    }
}

contract AetherCirrusTest is SwapTest {
    uint256 private constant ONE = 1e6;
    uint256 private constant FEE_BPS = 30;
    uint256 private constant PERIOD = 1 hours;
    uint256 private constant SPREAD = 1 days;
    uint256 private constant ALL = type(uint256).max;
    MockUsdc private constant USDC = MockUsdc(LibAetherUsd.USDC);
    AetherUSD private constant AUSD = AetherUSD(LibAetherUsd.AUSD);

    event Shared(address indexed token, uint256 toDividends, uint256 toTreasury);
    event Converted(address indexed token, uint256 amountIn, uint256 amountOut);
    event Paid(uint256 amount);
    event OperatorSet(address indexed operator);

    address private diamond;
    AetherLock private lock;
    AetherNimbus private dividends;
    AetherCirrus private cirrus;
    MockWeth private weth;
    MockToken private aether;
    address private treasury = address(0xFEE);
    address private keeper = address(0xCAFE);

    function setUp() public {
        vm.warp(500_000 * PERIOD);
        weth = new MockWeth();
        aether = new MockToken(0);
        vm.etch(address(USDC), address(new MockUsdc(0, 6)).code);
        vm.store(address(USDC), bytes32(uint256(3)), bytes32(uint256(6)));
        deployAetherUsd();

        diamond = address(new Aether(address(this), address(new DiamondCutFacet())));
        IDiamondCut.FacetCut[] memory cut = new IDiamondCut.FacetCut[](4);
        cut[0] = _add(address(new AetherSwapFacet()), swapSelectors());
        cut[1] = _add(address(new PoolCallbackFacet()), callbackSelectors());
        bytes4[] memory one = new bytes4[](1);
        one[0] = ConfigFacet.setFee.selector;
        cut[2] = _add(address(new ConfigFacet()), one);
        bytes4[] memory ownership = new bytes4[](3);
        ownership[0] = OwnershipFacet.owner.selector;
        ownership[1] = OwnershipFacet.transferOwnership.selector;
        ownership[2] = OwnershipFacet.acceptOwnership.selector;
        cut[3] = _add(address(new OwnershipFacet()), ownership);
        address other = address(new MockContract());
        IDiamondCut(diamond).diamondCut(
            cut,
            address(new AetherInit()),
            abi.encodeCall(AetherInit.init, (address(weth), other, other, other, new address[](0)))
        );

        lock = new AetherLock(address(aether));
        dividends = new AetherNimbus(address(AUSD), address(lock), PERIOD);
        cirrus = new AetherCirrus(diamond, address(dividends), address(weth), treasury, 5_000, SPREAD);
        cirrus.setOperator(keeper);
        ConfigFacet(diamond).setFee(address(cirrus), uint16(FEE_BPS));

        USDC.mint(address(this), 1_000_000 * ONE);
        USDC.approve(address(AUSD), ALL);
        AUSD.mint(address(this), 400_000 * ONE);
        _pool(address(weth), address(USDC));
        USDC.transfer(LibPoolSwap.poolV3(address(weth), address(USDC), 3000), 100_000 * ONE);
        aether.mint(alice, 100 ether);
        vm.deal(address(weth), 1_000_000 * ONE);

        vm.startPrank(alice);
        aether.approve(address(lock), ALL);
        lock.lock(100 ether);
        vm.stopPrank();
        vm.warp(block.timestamp + PERIOD);
    }

    function test_usdcAndAusdNeedNoSwap() public {
        USDC.transfer(address(cirrus), 100 * ONE);
        AUSD.transfer(address(cirrus), 40 * ONE);
        uint256 supply = AUSD.totalSupply();

        vm.prank(mallory);
        eq(cirrus.pay(), 0, "nothing on arrival");
        eq(USDC.balanceOf(treasury), 50 * ONE, "treasury's USDC");
        eq(AUSD.balanceOf(treasury), 20 * ONE, "treasury's aUSD");
        eq(AUSD.totalSupply(), supply + 50 * ONE, "minted from the USDC");
        eq(USDC.balanceOf(address(AUSD)), AUSD.totalSupply(), "backed");
        _empty(address(USDC));
        _waits(address(AUSD), 70 * ONE, 0);
        eq(dividends.roundCount(), 0, "no payment yet");

        vm.prank(mallory);
        eq(_rest(), 70 * ONE, "half of both, a day later");
        eq(AUSD.balanceOf(address(dividends)), 70 * ONE, "dividends");
        eq(USDC.balanceOf(mallory) + AUSD.balanceOf(mallory), 0, "nothing for the caller");
        _empty(address(AUSD));
        eq(dividends.claimable(alice, ALL), 70 * ONE, "claimable at once");
        vm.expectRevert(AetherCirrus.NothingToPay.selector);
        cirrus.pay();
    }

    function test_paidEvenlyOverTheDay() public {
        weth.mint(address(cirrus), 480 * ONE);
        _convert(address(weth), 240 * ONE);
        _streams(0, 240 * ONE, SPREAD);
        vm.expectRevert(AetherCirrus.NothingToPay.selector);
        cirrus.pay();
        for (uint256 i = 1; i <= 24; i++) {
            vm.warp(block.timestamp + 1 hours);
            _streams(10 * ONE, (240 - 10 * i) * ONE, SPREAD - i * 1 hours);
            eq(cirrus.pay(), 10 * ONE, "an hour's part");
            _waits(address(AUSD), (240 - 10 * i) * ONE, 0);
        }
        eq(dividends.roundCount(), 24, "one payment an hour");
        _empty(address(AUSD));
        vm.warp(block.timestamp + 1 hours);
        vm.expectRevert(AetherCirrus.NothingToPay.selector);
        cirrus.pay();
    }

    function test_newFeesJoinWhatIsLeft() public {
        weth.mint(address(cirrus), 1_000 * ONE);
        _convert(address(weth), 240 * ONE);
        vm.warp(block.timestamp + 12 hours);
        _convert(address(weth), 120 * ONE);
        _streams(120 * ONE, 240 * ONE, 18 hours);
        AUSD.transfer(address(cirrus), 2);
        eq(cirrus.pay(), 120 * ONE, "what the first half day released");
        _streams(0, 240 * ONE + 1, 18 hours);
        vm.warp(block.timestamp + 9 hours);
        eq(cirrus.pay(), 120 * ONE, "half of the rest in half of the time");
        vm.warp(block.timestamp + 10 days);
        _streams(120 * ONE + 1, 0, 0);
        eq(cirrus.pay(), 120 * ONE + 1, "all of it in the end");

        _convert(address(weth), 24 * ONE);
        _streams(0, 24 * ONE, SPREAD);
        vm.warp(block.timestamp + 2 hours);
        eq(cirrus.pay(), 2 * ONE, "the time without fees does not count");
    }

    function test_lockedForOneSecond() public {
        aether.mint(mallory, 100 ether);
        vm.warp(block.timestamp - block.timestamp % PERIOD + PERIOD - 1);
        weth.mint(address(cirrus), 480 * ONE);
        _convert(address(weth), 240 * ONE);
        vm.startPrank(mallory);
        aether.approve(address(lock), ALL);
        lock.lock(100 ether);
        vm.warp(block.timestamp + 1);
        lock.requestUnlock(100 ether);
        vm.stopPrank();
        for (uint256 i; i < 25; i++) {
            vm.warp(block.timestamp + 59 minutes);
            cirrus.pay();
            vm.warp(block.timestamp + 1 minutes);
        }
        uint256 his = dividends.claimable(mallory, ALL);
        require(his > 0 && his <= 5 * ONE, "half of one hour at most");
        eq(dividends.claimable(alice, ALL) + his, 240 * ONE - 1, "the rest for who stayed");
    }

    function test_priceMayOnlyFallWithTime() public {
        weth.mint(address(cirrus), 200_000 * ONE);
        eq(cirrus.leastFor(address(weth), 100 * ONE), 0, "nothing sold yet");
        eq(cirrus.leastFor(address(weth), 0), 0, "nothing asked");
        _priced(address(weth), 10_000 * ONE, 10_000);
        eq(cirrus.leastFor(address(weth), 100 * ONE), 89_910_089, "a tenth below, and this sale counts too");
        _refusedAt(8_991, address(weth));
        _priced(address(weth), 8_992);
        _refusedAt(8_981, address(weth));

        vm.warp(block.timestamp + 12 hours);
        _refusedAt(7_450, address(weth));
        _priced(address(weth), 7_500);
        eq(cirrus.leastFor(address(aether), 100 * ONE), 0, "each token has its own");

        vm.warp(block.timestamp + 36 hours);
        _refusedAt(4_400, address(weth));
        _priced(address(weth), 4_500);

        vm.warp(block.timestamp + 3 days - 1 minutes);
        require(cirrus.leastFor(address(weth), 1_000 * ONE) > 0, "until the last minute");
        vm.warp(block.timestamp + 1 minutes);
        eq(cirrus.leastFor(address(weth), 1_000 * ONE), 0, "forgotten");
        _priced(address(weth), 100);
        _refusedAt(80, address(weth));
    }

    function test_aSmallSaleSaysLittleAboutALargeOne() public {
        weth.mint(address(cirrus), 100_000 * ONE);
        _priced(address(weth), ONE / 10, 100_000);
        eq(cirrus.leastFor(address(weth), ONE / 10), 818_181, "as much again is held to it");
        _priced(address(weth), 1_000 * ONE, 10_000);
        _priced(address(weth), ONE / 10, 100_000);
        _refusedFor(1_000 * ONE, 8_100, address(weth));
        _priced(address(weth), 1_000 * ONE, 8_300);
        _refusedFor(100 * ONE, 8_000, address(weth));
    }

    function test_sellingLowerAgainAndAgain() public {
        weth.mint(address(cirrus), 100_000 * ONE);
        _priced(address(weth), 1_000 * ONE, 10_000);
        uint256 brought;
        for (uint256 i; i < 10; i++) {
            uint256 bps = cirrus.leastFor(address(weth), 100 * ONE) * 10_000 / (100 * ONE) + 1;
            brought += _priced(address(weth), 100 * ONE, bps);
        }
        require(brought > 850 * ONE, "as much as was sold before, for a seventh less at worst");
    }

    function test_aRefusedPriceLeavesEverythingAsItWas() public {
        weth.mint(address(cirrus), 200 * ONE);
        _priced(address(weth), 10_000);
        (uint256 due, uint256 left, uint256 endsAt) = cirrus.payments();
        uint256 owned = weth.balanceOf(address(cirrus));
        uint256 paid = weth.balanceOf(treasury);
        weth.mint(address(cirrus), 300 * ONE);
        _refusedAt(5_000, address(weth));
        eq(weth.balanceOf(address(cirrus)), owned + 300 * ONE, "the fees");
        eq(weth.balanceOf(treasury), paid, "the treasury");
        eq(weth.allowance(address(cirrus), diamond), 0, "the approval");
        (uint256 due2, uint256 left2, uint256 endsAt2) = cirrus.payments();
        require(due == due2 && left == left2 && endsAt == endsAt2, "the payments");
    }

    function test_anotherTokenIsSwapped() public {
        weth.mint(address(cirrus), 200 * ONE);
        eq(_convert(address(weth), 100 * ONE), 100 * ONE, "the swap fee comes back to it");
        eq(weth.balanceOf(treasury), 100 * ONE, "treasury's half, as it came");
        _waits(address(AUSD), 100 * ONE, 0);
        eq(_rest(), 100 * ONE, "paid");
        eq(AUSD.balanceOf(address(dividends)), 100 * ONE, "dividends");
        eq(weth.allowance(address(cirrus), diamond), 0, "approval");
        _empty(address(weth));
        _empty(address(AUSD));
        _empty(address(USDC));
    }

    function test_leavesWaitingAusdAlone() public {
        weth.mint(address(cirrus), 200 * ONE);
        AUSD.transfer(address(cirrus), 40 * ONE);
        eq(_convert(address(weth), 100 * ONE), 100 * ONE, "only what the swap brought");
        _waits(address(AUSD), 120 * ONE, 20 * ONE);
        _streams(0, 100 * ONE, SPREAD);
        eq(cirrus.pay(), 0, "shared like any fee");
        eq(AUSD.balanceOf(treasury), 20 * ONE, "treasury");
        eq(_rest(), 120 * ONE, "both");
        eq(AUSD.balanceOf(address(dividends)), 120 * ONE, "dividends");
    }

    function test_partOfItAtATime() public {
        weth.mint(address(cirrus), 200 * ONE);
        _convert(address(weth), 30 * ONE);
        eq(weth.balanceOf(treasury), 100 * ONE, "treasury paid in full");
        _waits(address(weth), 70 * ONE, 0);

        weth.mint(address(cirrus), 10 * ONE);
        _waits(address(weth), 75 * ONE, 5 * ONE);
        _convert(address(weth), 75 * ONE);
        eq(weth.balanceOf(treasury), 105 * ONE, "only half of what is new");
        _rest();
        eq(AUSD.balanceOf(address(dividends)), 105 * ONE, "the other half of all of it");
        _empty(address(weth));
    }

    function test_sharingAgainTakesNothingMore() public {
        weth.mint(address(cirrus), 200 * ONE);
        for (uint256 i; i < 3; i++) {
            vm.prank(mallory);
            cirrus.share(address(weth));
        }
        eq(weth.balanceOf(treasury), 100 * ONE, "once");
        _waits(address(weth), 100 * ONE, 0);
        USDC.transfer(address(cirrus), 10 * ONE);
        cirrus.share(address(USDC));
        cirrus.share(address(USDC));
        AUSD.transfer(address(cirrus), 10 * ONE);
        cirrus.share(address(AUSD));
        cirrus.share(address(AUSD));
        _streams(0, 5 * ONE, SPREAD);
        eq(cirrus.pay(), 0, "what was set aside");
        _streams(0, 10 * ONE, SPREAD);
        eq(_rest(), 10 * ONE, "all of it");
        eq(AUSD.balanceOf(treasury), 5 * ONE, "treasury's aUSD");
        eq(USDC.balanceOf(treasury), 5 * ONE, "treasury");
        _empty(address(USDC));
        _empty(address(AUSD));

        USDC.transfer(address(cirrus), 10 * ONE);
        AUSD.transfer(address(cirrus), 10 * ONE);
        _waits(address(USDC), 5 * ONE, 5 * ONE);
        _waits(address(AUSD), 5 * ONE, 5 * ONE);
        cirrus.pay();
        eq(_rest(), 10 * ONE, "the next fees by halves again");
        cirrus.share(address(aether));
        _waits(address(aether), 0, 0);
    }

    function test_feesOfRealSwaps() public {
        USDC.transfer(alice, 3_000 * ONE);
        vm.startPrank(alice);
        USDC.approve(diamond, ALL);
        _swap(address(USDC), address(AUSD), legs(ausdLeg(address(USDC), address(AUSD))), alice);
        _swap(address(USDC), address(weth), legs(poolLeg(address(USDC), address(weth), 0)), alice);
        _swap(
            address(USDC), address(0), legs(poolLeg(address(USDC), address(weth), 0), unwrapLeg(address(weth))), alice
        );
        vm.stopPrank();
        eq(AUSD.balanceOf(address(cirrus)), 3 * ONE, "fee in aUSD");
        eq(weth.balanceOf(address(cirrus)), 3 * ONE, "fee in WETH");
        eq(address(cirrus).balance, 3 * ONE, "fee in Ether");
        _waits(address(weth), 3 * ONE, 3 * ONE);

        cirrus.pay();
        _convert(address(weth), 3 * ONE);
        eq(_rest(), 45 * ONE / 10, "all of it a day later");
        eq(address(cirrus).balance, 0, "Ether wrapped");
        eq(weth.balanceOf(treasury), 3 * ONE, "treasury's WETH");
        eq(AUSD.balanceOf(treasury), 15 * ONE / 10, "treasury's aUSD");
        eq(dividends.roundCount(), 1, "one payment for the hour");

        uint256 before = AUSD.balanceOf(alice);
        vm.prank(alice);
        dividends.claim(ALL);
        eq(AUSD.balanceOf(alice) - before, 45 * ONE / 10, "half of every fee");
    }

    function test_whatThePoolDoesNotTakeStays() public {
        weth.mint(address(cirrus), 200 * ONE);
        MockV3Pool(LibPoolSwap.poolV3(address(weth), address(USDC), 3000)).setMaxIn(60 * ONE);
        AetherSwapFacet.SwapParams memory params = _params(address(weth), 100 * ONE);
        params.routes[0].legs[0].amountIn = 60 * ONE;
        vm.prank(keeper);
        eq(cirrus.convert(params), 60 * ONE, "what was swapped");
        _waits(address(weth), 40 * ONE, 0);
        eq(weth.balanceOf(treasury), 100 * ONE, "treasury");
    }

    function test_onlyTheOperatorSwaps() public {
        weth.mint(address(cirrus), 200 * ONE);
        AetherSwapFacet.SwapParams memory params = _params(address(weth), 100 * ONE);
        _refused(mallory, params, AetherCirrus.NotOperator.selector);
        _refused(address(this), params, AetherCirrus.NotOperator.selector);
        vm.prank(mallory);
        vm.expectRevert(AetherCirrus.NotOwner.selector);
        cirrus.setOperator(mallory);
        vm.prank(keeper);
        vm.expectRevert(AetherCirrus.NotOwner.selector);
        cirrus.setOperator(mallory);

        cirrus.setOperator(address(0));
        eq(uint160(cirrus.operator()), 0, "none");
        _refused(keeper, params, AetherCirrus.NotOperator.selector);

        OwnershipFacet(diamond).transferOwnership(alice);
        vm.prank(alice);
        OwnershipFacet(diamond).acceptOwnership();
        vm.expectRevert(AetherCirrus.NotOwner.selector);
        cirrus.setOperator(keeper);
        vm.prank(alice);
        cirrus.setOperator(keeper);
        _convert(address(weth), 100 * ONE);
    }

    function test_theOperatorCannotSendItElsewhere() public {
        weth.mint(address(cirrus), 200 * ONE);
        USDC.transfer(address(cirrus), 200 * ONE);
        AUSD.transfer(address(cirrus), 200 * ONE);
        bytes4 refused = AetherCirrus.InvalidSwap.selector;

        AetherSwapFacet.SwapParams memory params = _params(address(weth), 100 * ONE);
        params.recipient = keeper;
        _refused(keeper, params, refused);

        params = _params(address(weth), 100 * ONE);
        params.tokenOut = address(USDC);
        _refused(keeper, params, refused);

        params = _params(address(weth), 100 * ONE);
        params.minAmountOut = 0;
        _refused(keeper, params, refused);

        _refused(keeper, _params(address(weth), 100 * ONE + 1), refused);
        _refused(keeper, _params(address(USDC), 10 * ONE), refused);
        _refused(keeper, _params(address(AUSD), 10 * ONE), refused);
        _refused(keeper, _params(address(0), 10 * ONE), refused);

        params = _params(address(weth), 100 * ONE);
        params.minAmountOut = 100 * ONE;
        _refused(keeper, params, AetherSwapFacet.InsufficientOutput.selector);
        params = _params(address(weth), 100 * ONE);
        params.unwrapWeth = true;
        _refused(keeper, params, AetherSwapFacet.InvalidRoute.selector);

        eq(weth.balanceOf(address(cirrus)), 200 * ONE, "nothing moved");
        eq(weth.allowance(address(cirrus), diamond), 0, "nothing approved");
        eq(weth.balanceOf(treasury), 0, "nothing shared");
    }

    function test_waitsWhileNobodyLocks() public {
        AetherLock emptyLock = new AetherLock(address(aether));
        AetherNimbus emptyDividends = new AetherNimbus(address(AUSD), address(emptyLock), PERIOD);
        AetherCirrus waitingCirrus =
            new AetherCirrus(diamond, address(emptyDividends), address(weth), treasury, 5_000, SPREAD);
        USDC.transfer(address(waitingCirrus), 100 * ONE);
        eq(waitingCirrus.pay(), 0, "set aside");
        vm.warp(block.timestamp + SPREAD);
        USDC.transfer(address(waitingCirrus), 10 * ONE);
        vm.expectRevert(AetherNimbus.NothingLocked.selector);
        waitingCirrus.pay();
        eq(AUSD.balanceOf(address(waitingCirrus)), 50 * ONE, "all still there");
        eq(USDC.balanceOf(address(waitingCirrus)), 10 * ONE, "the new fees too");
        eq(USDC.balanceOf(treasury), 50 * ONE, "nothing more shared");
    }

    function test_noWayBackIn() public {
        bytes[3] memory calls = [
            abi.encodeCall(AetherCirrus.pay, ()),
            abi.encodeCall(AetherCirrus.share, (address(weth))),
            abi.encodeCall(AetherCirrus.convert, (_params(address(weth), ONE)))
        ];
        USDC.transfer(address(cirrus), 100 * ONE);
        weth.mint(address(cirrus), 100 * ONE);
        for (uint256 i; i < calls.length; i++) {
            ReentrantToken token = new ReentrantToken();
            token.mint(address(cirrus), 100 * ONE);
            token.armTransfer(address(cirrus), calls[i]);
            cirrus.share(address(token));
            require(token.tried() && !token.succeeded(), "went back in");
            require(bytes4(token.answer()) == AetherCirrus.Reentered.selector, "other reason");
            eq(token.balanceOf(treasury), 50 * ONE, "shared once");
        }
        cirrus.pay();
        eq(_rest(), 50 * ONE, "open again");
    }

    function test_tokensThatAreDifferent() public {
        StubbornToken stubborn = new StubbornToken();
        _pool(address(stubborn), address(USDC));
        USDC.transfer(LibPoolSwap.poolV3(address(stubborn), address(USDC), 3000), 1_000 * ONE);
        stubborn.mint(address(cirrus), 200 * ONE);
        AetherSwapFacet.SwapParams memory params = _params(address(stubborn), 100 * ONE);
        params.routes[0].legs[0].amountIn = 40 * ONE;
        vm.prank(keeper);
        cirrus.convert(params);
        eq(stubborn.allowance(address(cirrus), diamond), 0, "approval");
        _convert(address(stubborn), 60 * ONE);
        _rest();
        eq(AUSD.balanceOf(address(dividends)), 100 * ONE, "both");

        stubborn.mint(address(cirrus), 100 * ONE);
        cirrus.share(address(stubborn));
        stubborn.burn(address(cirrus), 20 * ONE);
        _waits(address(stubborn), 30 * ONE, 0);
        _convert(address(stubborn), 30 * ONE);
        stubborn.mint(address(cirrus), 100 * ONE);
        _waits(address(stubborn), 50 * ONE, 50 * ONE);

        RefusingToken refusing = new RefusingToken();
        refusing.mint(address(cirrus), 100 * ONE);
        _refused(keeper, _params(address(refusing), 50 * ONE), AetherCirrus.ApprovalFailed.selector);

        MockToken taxed = new MockToken(1_000);
        taxed.mint(address(cirrus), 100 * ONE);
        cirrus.share(address(taxed));
        eq(taxed.balanceOf(treasury), 45 * ONE, "treasury's half, less the token's tax");
        _waits(address(taxed), 50 * ONE, 0);
    }

    function test_whatItIsBuiltWith() public {
        address nimbus = address(dividends);
        address w = address(weth);
        _notBuilt(alice, nimbus, w, treasury, 5_000, SPREAD, AetherCirrus.InvalidAddress.selector);
        _notBuilt(diamond, alice, w, treasury, 5_000, SPREAD, AetherCirrus.InvalidAddress.selector);
        _notBuilt(diamond, nimbus, alice, treasury, 5_000, SPREAD, AetherCirrus.InvalidAddress.selector);
        _notBuilt(diamond, nimbus, w, address(0), 5_000, SPREAD, AetherCirrus.InvalidAddress.selector);
        _notBuilt(diamond, nimbus, w, treasury, 0, SPREAD, AetherCirrus.InvalidShare.selector);
        _notBuilt(diamond, nimbus, w, treasury, 10_001, SPREAD, AetherCirrus.InvalidShare.selector);
        _notBuilt(diamond, nimbus, w, treasury, 5_000, 0, AetherCirrus.InvalidSpread.selector);
        _notBuilt(diamond, nimbus, w, treasury, 5_000, 365 days + 1, AetherCirrus.InvalidSpread.selector);
        require(cirrus.aether() == diamond && address(cirrus.dividends()) == nimbus, "contracts");
        require(address(cirrus.ausd()) == address(AUSD) && address(cirrus.usdc()) == address(USDC), "tokens");
        require(address(cirrus.weth()) == w && cirrus.treasury() == treasury, "weth and treasury");
        eq(cirrus.dividendBps(), 5_000, "half");
        eq(cirrus.spread(), SPREAD, "over a day");
        eq(cirrus.PRICE_MEMORY(), 3 days, "memory");
        eq(cirrus.MAX_DROP_BPS(), 1_000, "drop");

        AetherCirrus all = new AetherCirrus(diamond, nimbus, w, treasury, 10_000, 365 days);
        USDC.transfer(address(all), 10 * ONE);
        all.pay();
        vm.warp(block.timestamp + 365 days);
        eq(all.pay(), 10 * ONE, "all of it");
        eq(USDC.balanceOf(treasury), 0, "none for the treasury");
    }

    function test_saysWhatItDid() public {
        weth.mint(address(cirrus), 200 * ONE);
        AetherSwapFacet.SwapParams memory params = _params(address(weth), 80 * ONE);
        vm.recordLogs();
        vm.prank(keeper);
        cirrus.convert(params);
        Seen memory seen = _seen();
        eq(seen.toDividends, 100 * ONE, "Shared: dividends");
        eq(seen.toTreasury, 100 * ONE, "Shared: treasury");
        eq(seen.amountIn, 80 * ONE, "Converted: in");
        eq(seen.amountOut, 80 * ONE, "Converted: out");
        eq(seen.paid, 0, "nothing paid yet");
        vm.warp(block.timestamp + SPREAD / 4);
        vm.recordLogs();
        cirrus.pay();
        eq(_seen().paid, 20 * ONE, "Paid");

        weth.mint(address(cirrus), 10 * ONE);
        vm.recordLogs();
        cirrus.share(address(weth));
        seen = _seen();
        eq(seen.toDividends, 5 * ONE, "only what is new");
        eq(seen.toTreasury, 5 * ONE, "only what is new");
        vm.recordLogs();
        cirrus.setOperator(alice);
        eq(uint256(vm.getRecordedLogs()[0].topics[1]), uint160(alice), "OperatorSet");
    }

    function testFuzz_nothingIsLost(uint256 seed) public {
        uint256 arrived;
        uint256 converted;
        uint256 fees;
        for (uint256 i; i < 12; i++) {
            uint256 roll = uint256(keccak256(abi.encode(seed, i)));
            uint256 amount = roll % (1_000 * ONE);
            uint256 action = (roll >> 128) % 5;
            if (action == 0) {
                weth.mint(address(cirrus), amount);
                arrived += amount;
            } else if (action == 1) {
                vm.deal(address(this), amount);
                (bool ok, ) = address(cirrus).call{ value: amount }("");
                require(ok, "takes Ether");
                arrived += amount;
            } else if (action == 2) {
                cirrus.share(address(weth));
            } else if (action == 3) {
                (uint256 forDividends, ) = cirrus.waiting(address(weth));
                uint256 part = amount == 0 ? 0 : forDividends * (amount % 100 + 1) / 100;
                if (part < 1_000) continue;
                converted += _convert(address(weth), part);
            } else {
                vm.warp(block.timestamp + roll % 30 hours);
                USDC.transfer(address(cirrus), amount);
                fees += amount / 2;
                if (amount > 1) cirrus.pay();
            }
            (uint256 due, uint256 left, ) = cirrus.payments();
            eq(due + left, AUSD.balanceOf(address(cirrus)), "every aUSD is on its way");
            eq(due + left + AUSD.balanceOf(address(dividends)), converted + fees, "to the dividends");
            (uint256 kept, uint256 owed) = cirrus.waiting(address(weth));
            eq(kept + owed + converted + weth.balanceOf(treasury), arrived, "all of it is somewhere");
            uint256 forLockers = kept + converted;
            require(forLockers <= arrived / 2 && forLockers + 12 >= arrived / 2, "half, but for rounding");
            eq(weth.balanceOf(address(cirrus)) + address(cirrus).balance, kept + owed, "held");
            eq(weth.allowance(address(cirrus), diamond), 0, "approval");
            eq(USDC.balanceOf(address(AUSD)), AUSD.totalSupply(), "backed");
        }
        if (converted + fees == AUSD.balanceOf(address(dividends))) return;
        _rest();
        eq(AUSD.balanceOf(address(dividends)), converted + fees, "all of it within a day");
    }

    function testFuzz_payingMoreOftenChangesNothing(uint256 seed) public {
        weth.mint(address(cirrus), 2_000 * ONE);
        _convert(address(weth), 1_000 * ONE);
        uint256 began = block.timestamp;
        uint256 paid;
        uint256 calls;
        while (block.timestamp < began + SPREAD) {
            seed = uint256(keccak256(abi.encode(seed)));
            vm.warp(block.timestamp + 1 + seed % 6 hours);
            if (seed >> 128 & 1 == 1) cirrus.share(address(AUSD));
            paid += cirrus.pay();
            calls++;
            uint256 time = block.timestamp - began;
            uint256 even = time < SPREAD ? 1_000 * ONE * time / SPREAD : 1_000 * ONE;
            require(paid <= even && paid + 2 * calls >= even, "even over the day");
        }
        eq(paid, 1_000 * ONE, "all of it");
    }

    struct Seen {
        uint256 toDividends;
        uint256 toTreasury;
        uint256 amountIn;
        uint256 amountOut;
        uint256 paid;
    }

    function _seen() private returns (Seen memory seen) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter != address(cirrus)) continue;
            bytes32 topic = logs[i].topics[0];
            if (topic == Shared.selector) {
                eq(uint256(logs[i].topics[1]), uint160(address(weth)), "Shared: token");
                (seen.toDividends, seen.toTreasury) = abi.decode(logs[i].data, (uint256, uint256));
            } else if (topic == Converted.selector) {
                eq(uint256(logs[i].topics[1]), uint160(address(weth)), "Converted: token");
                (seen.amountIn, seen.amountOut) = abi.decode(logs[i].data, (uint256, uint256));
            } else if (topic == Paid.selector) {
                seen.paid = abi.decode(logs[i].data, (uint256));
            }
        }
    }

    function _swap(address tokenIn, address tokenOut, AetherSwapFacet.Leg[] memory list, address to) private {
        AetherSwapFacet(diamond).execute(swap(tokenIn, tokenOut, 1_000 * ONE, list, dust(), to));
    }

    function _params(address token, uint256 amount) private view returns (AetherSwapFacet.SwapParams memory params) {
        params = swap(
            token,
            address(AUSD),
            amount,
            legs(poolLeg(token, address(USDC), 0), ausdLeg(address(USDC), address(AUSD))),
            dust(address(USDC)),
            address(cirrus)
        );
        params.minAmountOut = 1;
    }

    function _convert(address token, uint256 amount) private returns (uint256) {
        AetherSwapFacet.SwapParams memory params = _params(token, amount);
        vm.prank(keeper);
        return cirrus.convert(params);
    }

    function _priced(address token, uint256 bps) private returns (uint256) {
        return _priced(token, 100 * ONE, bps);
    }

    function _priced(address token, uint256 amount, uint256 bps) private returns (uint256) {
        AetherSwapFacet.SwapParams memory params = _atPrice(token, amount, bps);
        vm.prank(keeper);
        return cirrus.convert(params);
    }

    function _refusedAt(uint256 bps, address token) private {
        _refusedFor(100 * ONE, bps, token);
    }

    function _refusedFor(uint256 amount, uint256 bps, address token) private {
        _refused(keeper, _atPrice(token, amount, bps), AetherCirrus.PriceTooLow.selector);
    }

    function _atPrice(address token, uint256 amount, uint256 bps)
        private
        returns (AetherSwapFacet.SwapParams memory params)
    {
        address pool = LibPoolSwap.poolV3(token, address(USDC), 500);
        if (pool.code.length == 0) {
            vm.etch(pool, address(new PricedPool()).code);
            USDC.transfer(pool, 50_000 * ONE);
        }
        PricedPool(pool).setUp(token, address(USDC), bps);
        params = _params(token, amount);
        params.routes[0].legs[0].v3Single.fee = 500;
    }

    function _rest() private returns (uint256) {
        vm.warp(block.timestamp + SPREAD);
        return cirrus.pay();
    }

    function _streams(uint256 due, uint256 left, uint256 time) private view {
        (uint256 now_, uint256 later, uint256 endsAt) = cirrus.payments();
        eq(now_, due, "due");
        eq(later, left, "left");
        eq(endsAt > block.timestamp ? endsAt - block.timestamp : 0, time, "time left");
    }

    function _refused(address caller, AetherSwapFacet.SwapParams memory params, bytes4 selector) private {
        vm.prank(caller);
        (bool ok, bytes memory reason) = address(cirrus).call(abi.encodeCall(AetherCirrus.convert, (params)));
        require(!ok, "went through");
        require(bytes4(reason) == selector, "other reason");
    }

    function _notBuilt(address a, address d, address w, address t, uint256 bps, uint256 time, bytes4 selector)
        private
    {
        try new AetherCirrus(a, d, w, t, bps, time) returns (AetherCirrus) {
            revert("built");
        } catch (bytes memory reason) {
            require(bytes4(reason) == selector, "other reason");
        }
    }

    function _waits(address token, uint256 forDividends, uint256 forTreasury) private view {
        (uint256 kept, uint256 owed) = cirrus.waiting(token);
        eq(kept, forDividends, "waiting for dividends");
        eq(owed, forTreasury, "waiting for the treasury");
    }

    function _empty(address token) private view {
        eq(MockToken(token).balanceOf(address(cirrus)), 0, "left in the contract");
        _waits(token, 0, 0);
    }

    function _pool(address tokenA, address tokenB) private {
        address pool = LibPoolSwap.poolV3(tokenA, tokenB, 3000);
        vm.etch(pool, address(new MockV3Pool()).code);
        (address token0, address token1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        MockV3Pool(pool).setUp(token0, token1);
        MockToken(tokenA).mint(pool, 100_000 * ONE);
    }

    function _add(address facet, bytes4[] memory selectors) private pure returns (IDiamondCut.FacetCut memory) {
        return IDiamondCut.FacetCut(facet, IDiamondCut.FacetCutAction.Add, selectors);
    }
}
