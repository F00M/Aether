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

contract AetherCirrusTest is SwapTest {
    uint256 private constant ONE = 1e6;
    uint256 private constant FEE_BPS = 30;
    uint256 private constant PERIOD = 1 hours;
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
        cirrus = new AetherCirrus(diamond, address(dividends), address(weth), treasury, 5_000);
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

    function test_usdcAndAusdGoStraightIn() public {
        USDC.transfer(address(cirrus), 100 * ONE);
        AUSD.transfer(address(cirrus), 40 * ONE);
        uint256 supply = AUSD.totalSupply();

        vm.prank(mallory);
        eq(cirrus.pay(), 70 * ONE, "half of both");

        eq(USDC.balanceOf(treasury), 50 * ONE, "treasury's USDC");
        eq(AUSD.balanceOf(treasury), 20 * ONE, "treasury's aUSD");
        eq(AUSD.balanceOf(address(dividends)), 70 * ONE, "dividends");
        eq(AUSD.totalSupply(), supply + 50 * ONE, "minted from the USDC");
        eq(USDC.balanceOf(address(AUSD)), AUSD.totalSupply(), "backed");
        eq(USDC.balanceOf(mallory) + AUSD.balanceOf(mallory), 0, "nothing for the caller");
        _empty(address(USDC));
        _empty(address(AUSD));
        eq(dividends.claimable(alice, ALL), 70 * ONE, "claimable at once");
        vm.expectRevert(AetherCirrus.NothingToPay.selector);
        cirrus.pay();
    }

    function test_anotherTokenIsSwapped() public {
        weth.mint(address(cirrus), 200 * ONE);
        eq(_convert(address(weth), 100 * ONE), 100 * ONE, "the swap fee comes back to it");
        eq(weth.balanceOf(treasury), 100 * ONE, "treasury's half, as it came");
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
        _waits(address(AUSD), 20 * ONE, 20 * ONE);
        eq(cirrus.pay(), 20 * ONE, "shared like any fee");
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
        eq(cirrus.pay(), 10 * ONE, "what was set aside");
        eq(USDC.balanceOf(treasury), 5 * ONE, "treasury");
        _empty(address(USDC));
        _empty(address(AUSD));

        USDC.transfer(address(cirrus), 10 * ONE);
        AUSD.transfer(address(cirrus), 10 * ONE);
        _waits(address(USDC), 5 * ONE, 5 * ONE);
        _waits(address(AUSD), 5 * ONE, 5 * ONE);
        eq(cirrus.pay(), 10 * ONE, "the next fees by halves again");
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
            new AetherCirrus(diamond, address(emptyDividends), address(weth), treasury, 5_000);
        USDC.transfer(address(waitingCirrus), 100 * ONE);
        vm.expectRevert(AetherNimbus.NothingLocked.selector);
        waitingCirrus.pay();
        eq(USDC.balanceOf(address(waitingCirrus)), 100 * ONE, "all still there");
        eq(USDC.balanceOf(treasury), 0, "nothing shared");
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
        eq(cirrus.pay(), 50 * ONE, "open again");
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
        _notBuilt(alice, nimbus, w, treasury, 5_000, AetherCirrus.InvalidAddress.selector);
        _notBuilt(diamond, alice, w, treasury, 5_000, AetherCirrus.InvalidAddress.selector);
        _notBuilt(diamond, nimbus, alice, treasury, 5_000, AetherCirrus.InvalidAddress.selector);
        _notBuilt(diamond, nimbus, w, address(0), 5_000, AetherCirrus.InvalidAddress.selector);
        _notBuilt(diamond, nimbus, w, treasury, 0, AetherCirrus.InvalidShare.selector);
        _notBuilt(diamond, nimbus, w, treasury, 10_001, AetherCirrus.InvalidShare.selector);
        require(cirrus.aether() == diamond && address(cirrus.dividends()) == nimbus, "contracts");
        require(address(cirrus.ausd()) == address(AUSD) && address(cirrus.usdc()) == address(USDC), "tokens");
        require(address(cirrus.weth()) == w && cirrus.treasury() == treasury, "weth and treasury");
        eq(cirrus.dividendBps(), 5_000, "half");

        AetherCirrus all = new AetherCirrus(diamond, nimbus, w, treasury, 10_000);
        USDC.transfer(address(all), 10 * ONE);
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
        eq(seen.paid, 80 * ONE, "Paid");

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
                USDC.transfer(address(cirrus), amount);
                fees += amount;
                if (fees / 2 > 0 && amount > 1) cirrus.pay();
            }
            (uint256 kept, uint256 owed) = cirrus.waiting(address(weth));
            eq(kept + owed + converted + weth.balanceOf(treasury), arrived, "all of it is somewhere");
            uint256 forLockers = kept + converted;
            require(forLockers <= arrived / 2 && forLockers + 12 >= arrived / 2, "half, but for rounding");
            eq(weth.balanceOf(address(cirrus)) + address(cirrus).balance, kept + owed, "held");
            eq(weth.allowance(address(cirrus), diamond), 0, "approval");
            eq(USDC.balanceOf(address(AUSD)), AUSD.totalSupply(), "backed");
        }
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

    function _refused(address caller, AetherSwapFacet.SwapParams memory params, bytes4 selector) private {
        vm.prank(caller);
        (bool ok, bytes memory reason) = address(cirrus).call(abi.encodeCall(AetherCirrus.convert, (params)));
        require(!ok, "went through");
        require(bytes4(reason) == selector, "other reason");
    }

    function _notBuilt(address a, address d, address w, address t, uint256 bps, bytes4 selector) private {
        try new AetherCirrus(a, d, w, t, bps) returns (AetherCirrus) {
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
