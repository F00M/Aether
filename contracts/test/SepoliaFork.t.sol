pragma solidity ^0.8.24;

import { AetherSwapFacet } from "../src/diamond/facets/AetherSwapFacet.sol";
import { DexManagerFacet } from "../src/diamond/facets/DexManagerFacet.sol";
import { IDiamondCut, IERC173 } from "../src/diamond/interfaces/IDiamond.sol";
import { IERC20V2, IWETH9V2 } from "../src/diamond/libraries/LibAsset.sol";
import { SwapTest } from "./utils/SwapTest.sol";

interface IPermit2Allowance {
    function allowance(address owner, address token, address spender)
        external
        view
        returns (uint160 amount, uint48 expiration, uint48 nonce);
}

contract SepoliaForkTest is SwapTest {
    address private constant DIAMOND = 0xD21D6bCF47e8b7a0611C0d1d2f718c94B0aC3334;
    address private constant UNIVERSAL_ROUTER = 0x3A9D48AB9751398BbFa63ad67599Bb04e4BdF98b;
    address private constant V2_ROUTER = 0xeE567Fe1712Faf6149d80dA1E6934E354124CfE3;
    address private constant POOL_MANAGER = 0xE03A1074c86CFeDd5C142C4F04F1a1536e203543;
    address private constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    IWETH9V2 private constant WETH = IWETH9V2(0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14);
    IERC20V2 private constant USDC = IERC20V2(0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238);
    uint256 private constant AMOUNT = 0.001 ether;
    uint256 private constant BLOCKS_BEHIND = 10;

    AetherSwapFacet private constant aether = AetherSwapFacet(DIAMOND);
    DexManagerFacet private constant dex = DexManagerFacet(DIAMOND);

    function setUp() public {
        string memory url = vm.envOr("SEPOLIA_RPC_URL", string("https://ethereum-sepolia-rpc.publicnode.com"));
        vm.createSelectFork(url, _latestBlock(url) - BLOCKS_BEHIND);
        IDiamondCut.FacetCut[] memory cut = new IDiamondCut.FacetCut[](2);
        cut[0] = IDiamondCut.FacetCut(
            address(new AetherSwapFacet()), IDiamondCut.FacetCutAction.Replace, swapSelectors()
        );
        cut[1] = IDiamondCut.FacetCut(address(new DexManagerFacet()), IDiamondCut.FacetCutAction.Replace, dexSelectors());
        vm.prank(IERC173(DIAMOND).owner());
        IDiamondCut(DIAMOND).diamondCut(cut, address(0), "");

        vm.deal(alice, 10 ether);
        vm.startPrank(alice);
        WETH.deposit{ value: 5 ether }();
        WETH.approve(DIAMOND, type(uint256).max);
        vm.stopPrank();
    }

    function test_upgradeKeepsConfiguration() public view {
        require(keccak256(bytes(aether.VERSION())) == keccak256("3.3.0"), "version");
        require(dex.weth() == address(WETH), "weth");
        require(dex.permit2() == PERMIT2, "permit2");
        require(dex.universalRouter() == UNIVERSAL_ROUTER, "router");
        require(dex.allowedExternalTarget(UNIVERSAL_ROUTER), "router target");
        require(dex.allowedExternalTarget(V2_ROUTER), "v2 target");
    }

    function test_directPools() public {
        AetherSwapFacet.LegType[2] memory types =
            [AetherSwapFacet.LegType.V3_POOL, AetherSwapFacet.LegType.V2_PAIR];
        for (uint256 i; i < types.length; i++) {
            AetherSwapFacet.Leg memory leg = poolLeg(address(WETH), address(USDC), 0);
            leg.legType = types[i];
            _swapAndCheck(leg);
        }
    }

    function test_universalRouter() public {
        bytes[] memory inputs = new bytes[](2);
        inputs[0] = abi.encode(address(WETH), UNIVERSAL_ROUTER, uint160(AMOUNT));
        inputs[1] = abi.encode(
            DIAMOND, uint256(1) << 255, uint256(0), abi.encodePacked(address(WETH), uint24(3000), address(USDC)), false
        );
        _swapAndCheck(
            callLeg(
                AetherSwapFacet.LegType.UNIVERSAL_ROUTER,
                UNIVERSAL_ROUTER,
                address(WETH),
                address(USDC),
                0,
                abi.encodeWithSignature("execute(bytes,bytes[],uint256)", hex"0200", inputs, block.timestamp)
            )
        );
        (uint160 left, , ) = IPermit2Allowance(PERMIT2).allowance(DIAMOND, address(WETH), UNIVERSAL_ROUTER);
        eq(left, 0, "permit2 allowance");
    }

    function test_v2Router() public {
        address[] memory path = new address[](2);
        path[0] = address(WETH);
        path[1] = address(USDC);
        _swapAndCheck(
            callLeg(
                AetherSwapFacet.LegType.EXTERNAL_CALL,
                V2_ROUTER,
                address(WETH),
                address(USDC),
                0,
                abi.encodeWithSignature(
                    "swapExactTokensForTokens(uint256,uint256,address[],address,uint256)",
                    AMOUNT,
                    0,
                    path,
                    DIAMOND,
                    block.timestamp
                )
            )
        );
        eq(WETH.allowance(DIAMOND, V2_ROUTER), 0, "direct allowance");
    }

    function test_targetsInUsePassAndTokensDoNot() public {
        address owner = IERC173(DIAMOND).owner();
        address[3] memory used = [UNIVERSAL_ROUTER, V2_ROUTER, POOL_MANAGER];
        address[3] memory refused = [address(WETH), address(USDC), PERMIT2];
        vm.startPrank(owner);
        for (uint256 i; i < used.length; i++) dex.setExternalTarget(used[i], true);
        for (uint256 i; i < refused.length; i++) {
            vm.expectRevert(DexManagerFacet.InvalidTarget.selector);
            dex.setExternalTarget(refused[i], true);
        }
        vm.stopPrank();
    }

    function _latestBlock(string memory url) private returns (uint256 number) {
        bytes memory answer = vm.rpc(url, "eth_blockNumber", "[]");
        for (uint256 i; i < answer.length; i++) number = number << 8 | uint8(answer[i]);
    }

    function _swapAndCheck(AetherSwapFacet.Leg memory leg) private {
        vm.deal(DIAMOND, DIAMOND.balance + 1 ether);
        vm.prank(alice);
        WETH.transfer(DIAMOND, 1 ether);
        uint256 wethStray = WETH.balanceOf(DIAMOND);
        uint256 usdcStray = USDC.balanceOf(DIAMOND);
        uint256 nativeStray = DIAMOND.balance;
        uint256 wethBefore = WETH.balanceOf(alice);
        uint256 usdcBefore = USDC.balanceOf(alice);

        vm.recordLogs();
        vm.prank(alice);
        uint256 amountOut =
            aether.execute(swap(address(WETH), address(USDC), AMOUNT, legs(leg), dust(address(WETH)), alice));
        (uint256 amountIn, uint256 eventOut, uint256 feeAmount) = lastSwap();

        eq(wethBefore - WETH.balanceOf(alice), AMOUNT, "spent");
        eq(USDC.balanceOf(alice) - usdcBefore, amountOut, "received");
        eq(amountIn, AMOUNT, "event amountIn");
        eq(eventOut, amountOut, "event amountOut");
        eq(feeAmount, (amountOut + feeAmount) * 30 / 10000, "fee");
        eq(WETH.balanceOf(DIAMOND), wethStray, "weth stray");
        eq(USDC.balanceOf(DIAMOND), usdcStray, "usdc stray");
        eq(DIAMOND.balance, nativeStray, "native stray");
    }
}
