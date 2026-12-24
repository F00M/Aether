pragma solidity ^0.8.24;

import { AetherSwapFacet } from "../src/diamond/facets/AetherSwapFacet.sol";
import { IDiamondCut, IERC173 } from "../src/diamond/interfaces/IDiamond.sol";
import { IWETH9V2 } from "../src/diamond/libraries/LibAsset.sol";
import { LibAetherUsd } from "../src/diamond/libraries/LibAetherUsd.sol";
import { AetherUSD } from "../src/usd/AetherUSD.sol";
import { ICircleUsdc } from "./AetherUSDFork.t.sol";
import { SwapTest } from "./utils/SwapTest.sol";

contract AetherUsdLegForkTest is SwapTest {
    address private constant DIAMOND = 0xD21D6bCF47e8b7a0611C0d1d2f718c94B0aC3334;
    AetherSwapFacet private constant AETHER = AetherSwapFacet(DIAMOND);
    IWETH9V2 private constant WETH = IWETH9V2(0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14);
    ICircleUsdc private constant USDC = ICircleUsdc(LibAetherUsd.USDC);
    AetherUSD private constant AUSD = AetherUSD(LibAetherUsd.AUSD);
    uint256 private constant AMOUNT = 0.001 ether;

    function setUp() public {
        forkSepolia();
        deployAetherUsd();
        IDiamondCut.FacetCut[] memory cut = new IDiamondCut.FacetCut[](1);
        cut[0] = IDiamondCut.FacetCut(
            address(new AetherSwapFacet()), IDiamondCut.FacetCutAction.Replace, swapSelectors()
        );
        vm.prank(IERC173(DIAMOND).owner());
        IDiamondCut(DIAMOND).diamondCut(cut, address(0), "");

        vm.deal(alice, 10 ether);
        vm.startPrank(alice);
        WETH.deposit{ value: 5 ether }();
        WETH.approve(DIAMOND, type(uint256).max);
        USDC.approve(DIAMOND, type(uint256).max);
        AUSD.approve(DIAMOND, type(uint256).max);
        vm.stopPrank();
    }

    function test_buyingPaysWhatUsdcPays() public {
        AetherSwapFacet.Leg memory pool = poolLeg(address(WETH), address(USDC), 0);
        uint256 before = vm.snapshotState();
        uint256 inUsdc = _swap(address(WETH), address(USDC), AMOUNT, legs(pool));
        vm.revertToState(before);
        uint256 reserve = USDC.balanceOf(address(AUSD));

        uint256 inAusd = _swap(address(WETH), address(AUSD), AMOUNT, legs(pool, _toAusd()));
        eq(inAusd, inUsdc, "same as USDC");
        eq(AUSD.balanceOf(alice), inAusd, "received");
        require(USDC.balanceOf(address(AUSD)) - reserve >= inAusd, "backed");
        eq(USDC.balanceOf(address(AUSD)), AUSD.totalSupply(), "nothing more, nothing less");
        eq(USDC.allowance(DIAMOND, address(AUSD)), 0, "approval used up");
    }

    function test_sellingPaysWhatUsdcPays() public {
        _swap(address(WETH), address(USDC), AMOUNT, legs(poolLeg(address(WETH), address(USDC), 0)));
        uint256 half = USDC.balanceOf(alice) / 2;
        vm.startPrank(alice);
        USDC.approve(address(AUSD), half);
        AUSD.mint(alice, half);
        vm.stopPrank();
        AetherSwapFacet.Leg memory pool = poolLeg(address(USDC), address(WETH), 0);

        uint256 before = vm.snapshotState();
        uint256 forUsdc = _swap(address(USDC), address(WETH), half, legs(pool));
        vm.revertToState(before);
        eq(_swap(address(AUSD), address(WETH), half, legs(_toUsdc(), pool)), forUsdc, "same as USDC");
        eq(AUSD.balanceOf(alice), 0, "aUSD spent");
        eq(USDC.balanceOf(address(AUSD)), AUSD.totalSupply(), "still backed");
    }

    function test_besideV4Pools() public {
        uint256 bought = _swap(
            address(WETH), address(AUSD), AMOUNT, legs(v4Leg(address(WETH), v4Hop(address(USDC), 3000, 60)), _toAusd())
        );
        require(bought > 0, "bought");
        AetherSwapFacet.Leg memory pool = v4Leg(address(USDC), v4Hop(address(0), 3000, 60));
        uint256 before = alice.balance;
        uint256 sold = _swap(address(AUSD), address(0), bought, legs(_toUsdc(), pool));
        eq(alice.balance - before, sold, "Ether received");
        require(sold > 0, "sold");
        eq(USDC.balanceOf(address(AUSD)), AUSD.totalSupply(), "still backed");
    }

    function test_pausedUsdcStopsTheSwapWhole() public {
        _swap(address(WETH), address(AUSD), AMOUNT, legs(poolLeg(address(WETH), address(USDC), 0), _toAusd()));
        uint256 held = AUSD.balanceOf(alice);
        vm.prank(USDC.pauser());
        USDC.pause();
        AetherSwapFacet.SwapParams memory params = swap(
            address(AUSD), address(WETH), held, legs(_toUsdc(), poolLeg(address(USDC), address(WETH), 0)), dust(), alice
        );
        vm.prank(alice);
        (bool ok, ) = DIAMOND.call(abi.encodeCall(AetherSwapFacet.execute, (params)));
        require(!ok, "went through");
        eq(AUSD.balanceOf(alice), held, "kept");
    }

    function _swap(address tokenIn, address tokenOut, uint256 amountIn, AetherSwapFacet.Leg[] memory list)
        private
        returns (uint256 amountOut)
    {
        uint256 usdc = USDC.balanceOf(DIAMOND);
        uint256 ausd = AUSD.balanceOf(DIAMOND);
        vm.prank(alice);
        amountOut = AETHER.execute(swap(tokenIn, tokenOut, amountIn, list, dust(), alice));
        eq(USDC.balanceOf(DIAMOND), usdc, "USDC left");
        eq(AUSD.balanceOf(DIAMOND), ausd, "aUSD left");
    }

    function _toAusd() private pure returns (AetherSwapFacet.Leg memory) {
        return ausdLeg(address(USDC), address(AUSD));
    }

    function _toUsdc() private pure returns (AetherSwapFacet.Leg memory) {
        return ausdLeg(address(AUSD), address(USDC));
    }
}
