pragma solidity ^0.8.24;

import { Aether } from "../src/diamond/Aether.sol";
import { AetherSwapFacet } from "../src/diamond/facets/AetherSwapFacet.sol";
import { ConfigFacet } from "../src/diamond/facets/ConfigFacet.sol";
import { DiamondCutFacet } from "../src/diamond/facets/DiamondCutFacet.sol";
import { PoolCallbackFacet } from "../src/diamond/facets/PoolCallbackFacet.sol";
import { AetherInit } from "../src/diamond/init/AetherInit.sol";
import { IDiamondCut } from "../src/diamond/interfaces/IDiamond.sol";
import { LibAetherUsd } from "../src/diamond/libraries/LibAetherUsd.sol";
import { LibPoolSwap } from "../src/diamond/libraries/LibPoolSwap.sol";
import { AetherUSD } from "../src/usd/AetherUSD.sol";
import { MockContract, MockToken, MockUsdc, MockV3Pool, MockWeth } from "./utils/Mocks.sol";
import { SwapTest } from "./utils/SwapTest.sol";

contract AetherUsdLegTest is SwapTest {
    uint256 private constant ONE = 1e6;
    uint256 private constant FEE_BPS = 30;
    MockUsdc private constant USDC = MockUsdc(LibAetherUsd.USDC);
    AetherUSD private constant AUSD = AetherUSD(LibAetherUsd.AUSD);

    address private diamond;
    address private feeRecipient = address(0xFEE);
    MockWeth private weth;
    MockToken private mid;

    function setUp() public {
        weth = new MockWeth();
        mid = new MockToken(0);
        vm.etch(address(USDC), address(new MockUsdc(0, 6)).code);
        vm.store(address(USDC), bytes32(uint256(3)), bytes32(uint256(6)));
        eq(USDC.decimals(), 6, "USDC decimals");
        deployAetherUsd();

        diamond = address(new Aether(address(this), address(new DiamondCutFacet())));
        IDiamondCut.FacetCut[] memory cut = new IDiamondCut.FacetCut[](3);
        cut[0] = _add(address(new AetherSwapFacet()), swapSelectors());
        cut[1] = _add(address(new PoolCallbackFacet()), callbackSelectors());
        bytes4[] memory setFee = new bytes4[](1);
        setFee[0] = ConfigFacet.setFee.selector;
        cut[2] = _add(address(new ConfigFacet()), setFee);
        address other = address(new MockContract());
        IDiamondCut(diamond).diamondCut(
            cut,
            address(new AetherInit()),
            abi.encodeCall(AetherInit.init, (address(weth), other, other, other, new address[](0)))
        );
        ConfigFacet(diamond).setFee(feeRecipient, uint16(FEE_BPS));

        USDC.mint(address(this), 10_000 * ONE);
        USDC.approve(address(AUSD), type(uint256).max);
        AUSD.mint(address(this), 6_000 * ONE);
        _pool(address(weth), address(USDC));
        _pool(address(AUSD), address(mid));
        USDC.transfer(LibPoolSwap.poolV3(address(weth), address(USDC), 3000), 1_000 * ONE);
        AUSD.transfer(LibPoolSwap.poolV3(address(AUSD), address(mid), 3000), 1_000 * ONE);
        USDC.transfer(alice, 1_000 * ONE);
        AUSD.transfer(alice, 1_000 * ONE);
        weth.mint(alice, 1_000 * ONE);
        vm.deal(alice, 1_000 * ONE);
        vm.deal(address(weth), 10_000 * ONE);
        vm.startPrank(alice);
        USDC.approve(diamond, type(uint256).max);
        AUSD.approve(diamond, type(uint256).max);
        weth.approve(diamond, type(uint256).max);
        vm.stopPrank();
    }

    function test_oneForOneBothWays() public {
        eq(uint8(AetherSwapFacet.LegType.AETHER_USD), 9, "numbering");
        uint256 supply = AUSD.totalSupply();

        vm.recordLogs();
        eq(_swapAs(address(USDC), address(AUSD), 100 * ONE, legs(_toAusd())), _net(100 * ONE), "minted");
        (uint256 amountIn, uint256 amountOut, uint256 feeAmount) = lastSwap();
        eq(amountIn, 100 * ONE, "event amountIn");
        eq(amountOut, _net(100 * ONE), "event amountOut");
        eq(feeAmount, _fee(100 * ONE), "event fee");
        eq(USDC.balanceOf(alice), 900 * ONE, "USDC paid");
        eq(AUSD.balanceOf(alice), 1_000 * ONE + _net(100 * ONE), "aUSD received");
        eq(AUSD.balanceOf(feeRecipient), _fee(100 * ONE), "fee in aUSD");
        eq(AUSD.totalSupply(), supply + 100 * ONE, "supply up");
        _nothingLeft();

        eq(_swapAs(address(AUSD), address(USDC), 40 * ONE, legs(_toUsdc())), _net(40 * ONE), "redeemed");
        eq(USDC.balanceOf(alice), 900 * ONE + _net(40 * ONE), "USDC received");
        eq(USDC.balanceOf(feeRecipient), _fee(40 * ONE), "fee in USDC");
        eq(AUSD.totalSupply(), supply + 60 * ONE, "supply down");
        _nothingLeft();
    }

    function test_afterAndBeforeAPool() public {
        uint256 bought = _swapAs(
            address(weth), address(AUSD), 50 * ONE, legs(poolLeg(address(weth), address(USDC), 0), _toAusd())
        );
        eq(bought, _net(50 * ONE), "WETH to aUSD");
        eq(USDC.balanceOf(alice), 1_000 * ONE, "no USDC on the way");

        uint256 sold = _swapAs(
            address(AUSD), address(weth), 30 * ONE, legs(_toUsdc(), poolLeg(address(USDC), address(weth), 0))
        );
        eq(sold, _net(30 * ONE), "aUSD to WETH");
        _nothingLeft();
    }

    function test_betweenTwoPools() public {
        uint256 bought = _swapAs(
            address(weth),
            address(mid),
            50 * ONE,
            legs(poolLeg(address(weth), address(USDC), 0), _toAusd(), poolLeg(address(AUSD), address(mid), 0))
        );
        eq(bought, _net(50 * ONE), "through both");
        eq(mid.balanceOf(alice), bought, "received");
        _nothingLeft();
    }

    function test_etherThroughAusd() public {
        AetherSwapFacet.Leg[] memory list = new AetherSwapFacet.Leg[](3);
        list[0] = wrapLeg(address(weth));
        list[1] = poolLeg(address(weth), address(USDC), 0);
        list[2] = _toAusd();
        AetherSwapFacet.SwapParams memory params = swap(address(0), address(AUSD), 10 * ONE, list, dust(), alice);
        vm.prank(alice);
        eq(AetherSwapFacet(diamond).execute{ value: 10 * ONE }(params), _net(10 * ONE), "Ether to aUSD");

        list[0] = _toUsdc();
        list[1] = poolLeg(address(USDC), address(weth), 0);
        params = swap(address(AUSD), address(weth), 10 * ONE, legs(list[0], list[1]), dust(), alice);
        params.unwrapWeth = true;
        uint256 before = alice.balance;
        vm.prank(alice);
        AetherSwapFacet(diamond).execute(params);
        eq(alice.balance - before, _net(10 * ONE), "aUSD to Ether");
        _nothingLeft();
    }

    function test_severalRoutesInOneSwap() public {
        AetherSwapFacet.SwapParams memory params = swap(
            address(weth), address(AUSD), 90 * ONE, legs(poolLeg(address(weth), address(USDC), 0), _toAusd()), dust(), alice
        );
        AetherSwapFacet.Route[] memory routes = new AetherSwapFacet.Route[](3);
        for (uint256 i; i < 3; i++) {
            routes[i].amountIn = 30 * ONE;
            routes[i].legs = params.routes[0].legs;
        }
        params.routes = routes;
        vm.prank(alice);
        eq(AetherSwapFacet(diamond).execute(params), _net(90 * ONE), "all three");
        _nothingLeft();
    }

    function test_onlyAusdAgainstUsdc() public {
        address[2][7] memory pairs = [
            [address(weth), address(AUSD)],
            [address(AUSD), address(weth)],
            [address(weth), address(USDC)],
            [address(USDC), address(weth)],
            [address(USDC), address(mid)],
            [address(USDC), address(USDC)],
            [address(AUSD), address(AUSD)]
        ];
        for (uint256 i; i < pairs.length; i++) {
            AetherSwapFacet.Leg[] memory list = new AetherSwapFacet.Leg[](1);
            list[0] = ausdLeg(pairs[i][0], pairs[i][1]);
            address tokenOut = pairs[i][1];
            if (pairs[i][0] == pairs[i][1]) {
                tokenOut = address(mid);
                list = legs(list[0], poolLeg(pairs[i][1], address(mid), 0));
            }
            _expectRevert(
                swap(pairs[i][0], tokenOut, ONE, list, dust(), alice), AetherSwapFacet.InvalidRoute.selector
            );
        }
    }

    function test_minimumIsChecked() public {
        AetherSwapFacet.Leg memory leg = _toAusd();
        leg.minAmountOut = 10 * ONE + 1;
        AetherSwapFacet.SwapParams memory params =
            swap(address(USDC), address(AUSD), 10 * ONE, legs(leg), dust(), alice);
        _expectRevert(params, AetherSwapFacet.InsufficientOutput.selector);
        params.routes[0].legs[0].minAmountOut = 10 * ONE;
        params.minAmountOut = _net(10 * ONE) + 1;
        _expectRevert(params, AetherSwapFacet.InsufficientOutput.selector);
        params.minAmountOut = _net(10 * ONE);
        vm.prank(alice);
        AetherSwapFacet(diamond).execute(params);
    }

    function test_strayFundsCannotPayForALeg() public {
        USDC.transfer(diamond, 500 * ONE);
        AUSD.transfer(diamond, 500 * ONE);
        AetherSwapFacet.Leg memory leg = _toAusd();
        leg.amountIn = 10 * ONE + 1;
        _expectRevert(
            swap(address(USDC), address(AUSD), 10 * ONE, legs(leg), dust(), alice),
            AetherSwapFacet.InvalidAmount.selector
        );
        leg = _toUsdc();
        leg.amountIn = 10 * ONE + 1;
        _expectRevert(
            swap(address(AUSD), address(USDC), 10 * ONE, legs(leg), dust(), alice),
            AetherSwapFacet.InvalidAmount.selector
        );
        eq(USDC.balanceOf(diamond), 500 * ONE, "stray USDC");
        eq(AUSD.balanceOf(diamond), 500 * ONE, "stray aUSD");
    }

    function test_whatALegLeavesComesBack() public {
        AetherSwapFacet.Leg memory leg = _toAusd();
        leg.amountIn = 6 * ONE;
        eq(_swapAs(address(USDC), address(AUSD), 10 * ONE, legs(leg)), _net(6 * ONE), "part minted");
        eq(USDC.balanceOf(alice), 994 * ONE, "rest returned");
        _nothingLeft();
    }

    function test_nobodySpendsTheDiamondsApproval() public {
        USDC.transfer(diamond, 500 * ONE);
        _swapAs(address(USDC), address(AUSD), 10 * ONE, legs(_toAusd()));
        eq(USDC.allowance(diamond, address(AUSD)), 0, "approval used up");
        vm.prank(mallory);
        (bool ok, ) = address(AUSD).call(abi.encodeCall(AetherUSD.mint, (mallory, ONE)));
        require(!ok, "minted on someone else's USDC");
        eq(USDC.balanceOf(diamond), 500 * ONE, "stray USDC stays");
    }

    function testFuzz_onlyTheCallersFundsMove(uint64 rawIn, uint64 rawPart, uint64 rawStray, bool minting) public {
        uint256 amountIn = uint256(rawIn) % (900 * ONE) + 1_000;
        uint256 part = uint256(rawPart) % amountIn + 1;
        uint256 stray = uint256(rawStray) % (1_000 * ONE);
        USDC.transfer(diamond, stray);
        AUSD.transfer(diamond, stray);
        uint256 supply = AUSD.totalSupply();
        (address tokenIn, address tokenOut) =
            minting ? (address(USDC), address(AUSD)) : (address(AUSD), address(USDC));
        AetherSwapFacet.Leg memory leg = ausdLeg(tokenIn, tokenOut);
        leg.amountIn = part;

        uint256 inBefore = MockToken(tokenIn).balanceOf(alice);
        uint256 outBefore = MockToken(tokenOut).balanceOf(alice);
        uint256 amountOut = _swapAs(tokenIn, tokenOut, amountIn, legs(leg));

        eq(amountOut, _net(part), "amountOut");
        eq(MockToken(tokenOut).balanceOf(alice) - outBefore, _net(part), "received");
        eq(inBefore - MockToken(tokenIn).balanceOf(alice), part, "spent");
        eq(AUSD.totalSupply(), minting ? supply + part : supply - part, "supply");
        eq(USDC.balanceOf(address(AUSD)), AUSD.totalSupply(), "backed");
        eq(USDC.balanceOf(diamond), stray, "stray USDC");
        eq(AUSD.balanceOf(diamond), stray, "stray aUSD");
        eq(USDC.allowance(diamond, address(AUSD)), 0, "approval");
    }

    function _swapAs(address tokenIn, address tokenOut, uint256 amountIn, AetherSwapFacet.Leg[] memory list)
        private
        returns (uint256)
    {
        AetherSwapFacet.SwapParams memory params = swap(tokenIn, tokenOut, amountIn, list, dust(), alice);
        vm.prank(alice);
        return AetherSwapFacet(diamond).execute(params);
    }

    function _expectRevert(AetherSwapFacet.SwapParams memory params, bytes4 selector) private {
        vm.prank(alice);
        (bool ok, bytes memory reason) = diamond.call(abi.encodeCall(AetherSwapFacet.execute, (params)));
        require(!ok, "went through");
        require(bytes4(reason) == selector, "other reason");
    }

    function _nothingLeft() private view {
        eq(USDC.balanceOf(diamond), 0, "USDC left");
        eq(AUSD.balanceOf(diamond), 0, "aUSD left");
        eq(weth.balanceOf(diamond), 0, "WETH left");
        eq(mid.balanceOf(diamond), 0, "mid left");
        eq(diamond.balance, 0, "Ether left");
        eq(USDC.allowance(diamond, address(AUSD)), 0, "approval left");
        eq(USDC.balanceOf(address(AUSD)), AUSD.totalSupply(), "backed");
    }

    function _toAusd() private pure returns (AetherSwapFacet.Leg memory) {
        return ausdLeg(address(USDC), address(AUSD));
    }

    function _toUsdc() private pure returns (AetherSwapFacet.Leg memory) {
        return ausdLeg(address(AUSD), address(USDC));
    }

    function _pool(address tokenA, address tokenB) private {
        address pool = LibPoolSwap.poolV3(tokenA, tokenB, 3000);
        vm.etch(pool, address(new MockV3Pool()).code);
        (address token0, address token1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        MockV3Pool(pool).setUp(token0, token1);
        if (tokenA == address(weth)) weth.mint(pool, 1_000 * ONE);
        if (tokenB == address(mid)) mid.mint(pool, 1_000 * ONE);
    }

    function _fee(uint256 amount) private pure returns (uint256) {
        return amount * FEE_BPS / 10000;
    }

    function _net(uint256 amount) private pure returns (uint256) {
        return amount - _fee(amount);
    }

    function _add(address facet, bytes4[] memory selectors) private pure returns (IDiamondCut.FacetCut memory) {
        return IDiamondCut.FacetCut(facet, IDiamondCut.FacetCutAction.Add, selectors);
    }
}
