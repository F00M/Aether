pragma solidity ^0.8.24;

import { AetherSwapFacet } from "../src/diamond/facets/AetherSwapFacet.sol";
import { IERC20V2, SafeTransferV2 } from "../src/diamond/libraries/LibAsset.sol";
import { AetherUSD } from "../src/usd/AetherUSD.sol";
import { SwapTest } from "./utils/SwapTest.sol";

interface ICircleUsdc is IERC20V2 {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function nonces(address owner) external view returns (uint256);
    function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)
        external;
    function pauser() external view returns (address);
    function pause() external;
    function unpause() external;
    function blacklister() external view returns (address);
    function blacklist(address account) external;
}

interface IV2Router {
    function addLiquidity(
        address tokenA,
        address tokenB,
        uint256 amountA,
        uint256 amountB,
        uint256 minA,
        uint256 minB,
        address to,
        uint256 deadline
    ) external returns (uint256 usedA, uint256 usedB, uint256 liquidity);
}

interface IV3Positions {
    struct MintParams {
        address token0;
        address token1;
        uint24 fee;
        int24 tickLower;
        int24 tickUpper;
        uint256 amount0Desired;
        uint256 amount1Desired;
        uint256 amount0Min;
        uint256 amount1Min;
        address recipient;
        uint256 deadline;
    }

    function createAndInitializePoolIfNecessary(address token0, address token1, uint24 fee, uint160 sqrtPriceX96)
        external
        returns (address pool);
    function mint(MintParams calldata params)
        external
        returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1);
}

interface IV4Manager {
    struct PoolKey {
        address currency0;
        address currency1;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
    }

    struct ModifyLiquidityParams {
        int24 tickLower;
        int24 tickUpper;
        int256 liquidityDelta;
        bytes32 salt;
    }

    function initialize(PoolKey memory key, uint160 sqrtPriceX96) external returns (int24 tick);
    function unlock(bytes calldata data) external returns (bytes memory);
    function modifyLiquidity(PoolKey memory key, ModifyLiquidityParams memory params, bytes calldata hookData)
        external
        returns (int256 delta, int256 fees);
    function sync(address currency) external;
    function settle() external payable returns (uint256 paid);
}

contract AetherUSDForkTest is SwapTest {
    AetherSwapFacet private constant AGGREGATOR = AetherSwapFacet(0xD21D6bCF47e8b7a0611C0d1d2f718c94B0aC3334);
    ICircleUsdc private constant USDC = ICircleUsdc(0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238);
    IERC20V2 private constant AETHER = IERC20V2(0xF3B4326b6Ca2E50C5eE7c82F3aEA3A357aAe262A);
    IV2Router private constant V2_ROUTER = IV2Router(0xeE567Fe1712Faf6149d80dA1E6934E354124CfE3);
    IV3Positions private constant V3_POSITIONS = IV3Positions(0x1238536071E1c677A632429e3655c799b22cDA52);
    IV4Manager private constant V4_MANAGER = IV4Manager(0xE03A1074c86CFeDd5C142C4F04F1a1536e203543);
    address private constant USDC_HOLDER = 0x72e46e15ef83c896de44B1874B4AF7dDAB5b4F74;
    address private constant AETHER_HOLDER = 0xC0ffe8d7A16051eEf120C0A0D610b66e51bedd48;
    bytes32 private constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");
    uint256 private constant KEY = uint256(keccak256("aUSD fork test"));
    uint256 private constant ONE = 1e6;
    uint256 private constant POOL_AUSD = 10_000 * ONE;
    uint256 private constant POOL_AETHER = 7_500 ether;

    AetherUSD private ausd;
    address private owner;

    function setUp() public {
        forkSepolia();
        ausd = new AetherUSD(address(USDC));
        owner = vm.addr(KEY);
        vm.startPrank(USDC_HOLDER);
        USDC.transfer(owner, 1_000 * ONE);
        USDC.transfer(address(this), POOL_AUSD);
        vm.stopPrank();
        vm.prank(AETHER_HOLDER);
        AETHER.transfer(address(this), POOL_AETHER);
        USDC.approve(address(ausd), type(uint256).max);
        vm.prank(owner);
        USDC.approve(address(ausd), type(uint256).max);
    }

    function test_realUsdcThereAndBack() public {
        vm.startPrank(owner);
        ausd.mint(owner, 1_000 * ONE);
        eq(USDC.balanceOf(owner), 0, "paid");
        eq(ausd.balanceOf(owner), 1_000 * ONE, "minted");
        ausd.redeem(owner, 1);
        ausd.redeem(owner, 1_000 * ONE - 1);
        vm.stopPrank();
        eq(USDC.balanceOf(owner), 1_000 * ONE, "all back");
        eq(USDC.balanceOf(address(ausd)), 0, "reserve empty");
    }

    function test_realUsdcPermit() public {
        vm.prank(owner);
        USDC.approve(address(ausd), 0);
        uint256 deadline = block.timestamp + 600;

        (uint8 v, bytes32 r, bytes32 s) = _signUsdc(5 * ONE, deadline);
        vm.prank(owner);
        ausd.mintWithPermit(owner, 5 * ONE, deadline, v, r, s);
        eq(ausd.balanceOf(owner), 5 * ONE, "approved and minted at once");
        vm.prank(owner);
        vm.expectRevert(SafeTransferV2.TransferFailed.selector);
        ausd.mintWithPermit(owner, 5 * ONE, deadline, v, r, s);

        (v, r, s) = _signUsdc(7 * ONE, deadline);
        vm.prank(mallory);
        USDC.permit(owner, address(ausd), 7 * ONE, deadline, v, r, s);
        vm.prank(owner);
        ausd.mintWithPermit(owner, 7 * ONE, deadline, v, r, s);
        eq(ausd.balanceOf(owner), 12 * ONE, "someone else sent the permit first");
    }

    function test_circleStopsUsdcNotTheBalance() public {
        vm.prank(owner);
        ausd.mint(owner, 10 * ONE);

        vm.prank(USDC.pauser());
        USDC.pause();
        vm.prank(owner);
        vm.expectRevert(SafeTransferV2.TransferFailed.selector);
        ausd.redeem(owner, ONE);
        eq(ausd.balanceOf(owner), 10 * ONE, "kept while paused");
        vm.prank(owner);
        ausd.transfer(alice, ONE);
        vm.prank(USDC.pauser());
        USDC.unpause();

        vm.prank(USDC.blacklister());
        USDC.blacklist(owner);
        vm.prank(owner);
        vm.expectRevert(SafeTransferV2.TransferFailed.selector);
        ausd.redeem(owner, ONE);
        eq(ausd.balanceOf(owner), 9 * ONE, "kept while blocked");
        vm.prank(alice);
        ausd.redeem(alice, ONE);
        eq(USDC.balanceOf(alice), ONE, "others are not affected");
    }

    function test_v2Pool() public {
        _mintForPool();
        ausd.approve(address(V2_ROUTER), POOL_AUSD);
        AETHER.approve(address(V2_ROUTER), POOL_AETHER);
        (uint256 usedAusd, uint256 usedAether, ) = V2_ROUTER.addLiquidity(
            address(ausd), address(AETHER), POOL_AUSD, POOL_AETHER, 0, 0, address(this), block.timestamp
        );
        eq(usedAusd, POOL_AUSD, "aUSD in the pool");
        eq(usedAether, POOL_AETHER, "AETHER in the pool");
        AetherSwapFacet.Leg memory leg = poolLeg(address(ausd), address(AETHER), 0);
        leg.legType = AetherSwapFacet.LegType.V2_PAIR;
        _swapThereAndBack(leg, _reversed(leg));
    }

    function test_v3Pool() public {
        _mintForPool();
        ausd.approve(address(V3_POSITIONS), POOL_AUSD);
        AETHER.approve(address(V3_POSITIONS), POOL_AETHER);
        IV3Positions.MintParams memory params;
        (params.token0, params.token1, params.amount0Desired, params.amount1Desired) = _sorted();
        params.fee = 3000;
        (params.tickLower, params.tickUpper) = (-887220, 887220);
        params.recipient = address(this);
        params.deadline = block.timestamp;
        V3_POSITIONS.createAndInitializePoolIfNecessary(params.token0, params.token1, 3000, _price());
        V3_POSITIONS.mint(params);
        AetherSwapFacet.Leg memory leg = poolLeg(address(ausd), address(AETHER), 0);
        _swapThereAndBack(leg, _reversed(leg));
    }

    function test_v4Pool() public {
        _mintForPool();
        V4_MANAGER.initialize(_v4Key(), _price());
        V4_MANAGER.unlock("");
        _swapThereAndBack(
            v4Leg(address(ausd), v4Hop(address(AETHER), 3000, 60)),
            v4Leg(address(AETHER), v4Hop(address(ausd), 3000, 60))
        );
    }

    function unlockCallback(bytes calldata) external returns (bytes memory) {
        require(msg.sender == address(V4_MANAGER), "manager");
        int256 liquidity = int256(_sqrt(POOL_AUSD * POOL_AETHER) * 999 / 1000);
        (int256 delta, ) = V4_MANAGER.modifyLiquidity(
            _v4Key(), IV4Manager.ModifyLiquidityParams(-887220, 887220, liquidity, 0), ""
        );
        (address token0, address token1, , ) = _sorted();
        _settle(token0, uint256(-(delta >> 128)));
        _settle(token1, uint256(-int256(int128(delta))));
        return "";
    }

    function _swapThereAndBack(AetherSwapFacet.Leg memory there, AetherSwapFacet.Leg memory back) private {
        vm.startPrank(owner);
        ausd.mint(owner, 100 * ONE);
        ausd.approve(address(AGGREGATOR), 100 * ONE);
        vm.recordLogs();
        uint256 bought =
            AGGREGATOR.execute(swap(address(ausd), address(AETHER), 100 * ONE, legs(there), dust(), owner));
        (, , uint256 fee) = lastSwap();
        eq(fee, (bought + fee) * 30 / 10000, "Aether fee");
        eq(AETHER.balanceOf(owner), bought, "AETHER received");
        eq(ausd.balanceOf(owner), 0, "aUSD spent");
        require(bought > 73 ether && bought < 75 ether, "price");

        AETHER.approve(address(AGGREGATOR), bought);
        uint256 returned =
            AGGREGATOR.execute(swap(address(AETHER), address(ausd), bought, legs(back), dust(), owner));
        eq(ausd.balanceOf(owner), returned, "aUSD received");
        require(returned > 98 * ONE && returned < 99 * ONE, "price back");

        uint256 before = USDC.balanceOf(owner);
        ausd.redeem(owner, returned);
        vm.stopPrank();
        eq(USDC.balanceOf(owner) - before, returned, "redeemed one to one");
        eq(ausd.balanceOf(address(AGGREGATOR)), 0, "nothing left behind");
        eq(USDC.balanceOf(address(ausd)), ausd.totalSupply(), "still backed");
    }

    function _reversed(AetherSwapFacet.Leg memory leg) private pure returns (AetherSwapFacet.Leg memory back) {
        back = poolLeg(leg.tokenOut, leg.tokenIn, 0);
        back.legType = leg.legType;
    }

    function _mintForPool() private {
        ausd.mint(address(this), POOL_AUSD);
    }

    function _settle(address currency, uint256 amount) private {
        V4_MANAGER.sync(currency);
        IERC20V2(currency).transfer(address(V4_MANAGER), amount);
        V4_MANAGER.settle();
    }

    function _v4Key() private view returns (IV4Manager.PoolKey memory) {
        (address token0, address token1, , ) = _sorted();
        return IV4Manager.PoolKey(token0, token1, 3000, 60, address(0));
    }

    function _sorted() private view returns (address token0, address token1, uint256 amount0, uint256 amount1) {
        return address(ausd) < address(AETHER)
            ? (address(ausd), address(AETHER), POOL_AUSD, POOL_AETHER)
            : (address(AETHER), address(ausd), POOL_AETHER, POOL_AUSD);
    }

    function _price() private view returns (uint160) {
        (, , uint256 amount0, uint256 amount1) = _sorted();
        return uint160(_sqrt((amount1 << 96) / amount0) << 48);
    }

    function _sqrt(uint256 value) private pure returns (uint256 root) {
        root = value;
        uint256 next = (value + 1) / 2;
        while (next < root) (root, next) = (next, (value / next + next) / 2);
    }

    function _signUsdc(uint256 value, uint256 deadline) private view returns (uint8 v, bytes32 r, bytes32 s) {
        bytes32 message = keccak256(
            abi.encode(PERMIT_TYPEHASH, owner, address(ausd), value, USDC.nonces(owner), deadline)
        );
        return vm.sign(KEY, keccak256(abi.encodePacked("\x19\x01", USDC.DOMAIN_SEPARATOR(), message)));
    }
}
