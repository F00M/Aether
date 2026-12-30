pragma solidity ^0.8.24;

import { AetherSwapFacet } from "../src/diamond/facets/AetherSwapFacet.sol";
import { IERC20V2 } from "../src/diamond/libraries/LibAsset.sol";
import { AetherCirrus } from "../src/fees/AetherCirrus.sol";
import { AetherLenticular } from "../src/peg/AetherLenticular.sol";
import { AetherLenticularProxy } from "../src/upgrade/AetherLenticularProxy.sol";
import { AetherZephyr } from "../src/upgrade/AetherZephyr.sol";
import { AetherUSD } from "../src/usd/AetherUSD.sol";
import { SwapTest } from "./utils/SwapTest.sol";

interface IStateView {
    function getSlot0(bytes32 id)
        external
        view
        returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee);
}

interface IFeeDiamond {
    function feeRecipient() external view returns (address);
}

struct PoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

struct Position {
    int24 tickLower;
    int24 tickUpper;
    int256 liquidityDelta;
    bytes32 salt;
}

interface IPoolManager {
    function initialize(PoolKey memory key, uint160 sqrtPriceX96) external returns (int24);
    function modifyLiquidity(PoolKey memory key, Position memory position, bytes calldata data)
        external
        returns (int256 delta, int256 fees);
    function unlock(bytes calldata data) external returns (bytes memory);
    function sync(address currency) external;
    function settle() external payable returns (uint256);
}

contract PoolOwner {
    IPoolManager private constant MANAGER = IPoolManager(0xE03A1074c86CFeDd5C142C4F04F1a1536e203543);

    function add(PoolKey memory key, Position memory position) external {
        MANAGER.unlock(abi.encode(key, position));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        (PoolKey memory key, Position memory position) = abi.decode(data, (PoolKey, Position));
        (int256 delta, ) = MANAGER.modifyLiquidity(key, position, "");
        _pay(key.currency0, uint256(-(delta >> 128)));
        _pay(key.currency1, uint256(-int256(int128(delta))));
        return "";
    }

    function _pay(address currency, uint256 amount) private {
        MANAGER.sync(currency);
        IERC20V2(currency).transfer(address(MANAGER), amount);
        MANAGER.settle();
    }
}

contract AetherLenticularForkTest is SwapTest {
    address private constant DIAMOND = 0xD21D6bCF47e8b7a0611C0d1d2f718c94B0aC3334;
    IERC20V2 private constant USDC = IERC20V2(0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238);
    AetherUSD private constant AUSD = AetherUSD(0x32b7C60Bf4E933eAbb8A92DE745cfE02b98E3d5F);
    IERC20V2 private constant AETHER = IERC20V2(0xF3B4326b6Ca2E50C5eE7c82F3aEA3A357aAe262A);
    address private constant WETH = 0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14;
    address private constant MANAGER = 0xE03A1074c86CFeDd5C142C4F04F1a1536e203543;
    IStateView private constant VIEW = IStateView(0xE1Dd9c3fA50EDB962E442f60DfBc432e24537E4C);
    address private constant USDC_HOLDER = 0x72e46e15ef83c896de44B1874B4AF7dDAB5b4F74;
    uint256 private constant ONE = 1e6;

    AetherLenticular private keeper;
    AetherCirrus private fees;
    uint256 private ethBefore;

    function setUp() public {
        forkSepolia();
        AetherZephyr zephyr = new AetherZephyr(DIAMOND, address(new AetherLenticular(DIAMOND)), 1 days);
        keeper = AetherLenticular(payable(address(new AetherLenticularProxy(address(zephyr)))));
        ethBefore = address(keeper).balance;
        fees = AetherCirrus(payable(IFeeDiamond(DIAMOND).feeRecipient()));
        vm.prank(USDC_HOLDER);
        USDC.transfer(address(this), 1_000_000 * ONE);
        USDC.approve(address(AUSD), type(uint256).max);
        USDC.approve(DIAMOND, type(uint256).max);
        AUSD.approve(DIAMOND, type(uint256).max);
        AUSD.mint(address(this), 500_000 * ONE);
    }

    function test_theDollarPoolComesBackWhenAusdIsSold() public {
        _restoreWholePool(true);
        _trade(address(AUSD), address(USDC), 0, 1, 150_000 * ONE);
        uint256 off = _dollarPrice();
        require(off > 1.05e18, "pushed off the peg");
        uint256 gain = _restoreWholePool(true);
        require(gain > 1_000 * ONE, "gain");
        _atPeg();
        _pays(gain);
    }

    function test_theDollarPoolComesBackWhenUsdcIsSold() public {
        _restoreWholePool(false);
        _trade(address(USDC), address(AUSD), 0, 1, 150_000 * ONE);
        require(_dollarPrice() < 0.95e18, "pushed off the peg");
        uint256 gain = _restoreWholePool(false);
        require(gain > 1_000 * ONE, "gain");
        _atPeg();
        _pays(gain);
    }

    function test_theEthPoolComesBackWhenAusdIsCheap() public {
        _trade(address(AUSD), address(0), 0, 1, 100_000 * ONE);
        uint256 cheap = _ethPrice();
        uint256 gain = _restoreBest(_throughEth(true), 60_000 * ONE);
        require(gain > 100 * ONE, "gain when aUSD is cheap");
        require(_ethPrice() < cheap, "aUSD per ETH came down");
    }

    function test_theEthPoolComesBackWhenAusdIsDear() public {
        vm.deal(address(this), 100 ether);
        _trade(address(0), address(AUSD), 0, 1, 6 ether);
        uint256 dear = _ethPrice();
        uint256 gain = _restoreBest(_throughEth(false), 60_000 * ONE);
        require(gain > 100 * ONE, "gain when aUSD is dear");
        require(_ethPrice() > dear, "aUSD per ETH came up");
    }

    function test_theAetherPoolComesBack() public {
        vm.prank(MANAGER);
        USDC.transfer(address(this), 8_000_000 * ONE);
        AUSD.mint(address(this), 8_000_000 * ONE);
        AetherSwapFacet.Leg memory leg;
        leg.legType = AetherSwapFacet.LegType.V2_PAIR;
        leg.tokenIn = address(AUSD);
        leg.tokenOut = address(AETHER);
        _execute(address(AUSD), address(AETHER), 8_000_000 * ONE, leg);
        AetherLenticular.Hop[] memory path = new AetherLenticular.Hop[](2);
        path[0] = AetherLenticular.Hop(AetherLenticular.Version.V3, address(USDC), address(AETHER), 3000, 60);
        path[1] = AetherLenticular.Hop(AetherLenticular.Version.V2, address(AETHER), address(AUSD), 0, 0);
        uint256 gain = _restoreBest(path, 500_000 * ONE);
        require(gain > 10 * ONE, "gain");
    }

    function test_aGapInTheLiquidityIsNoWayPastThePeg() public {
        PoolKey memory key = PoolKey(address(USDC), address(AUSD), 777, 1, address(0));
        PoolOwner pools = new PoolOwner();
        USDC.transfer(address(pools), 100_000 * ONE);
        AUSD.transfer(address(pools), 100_000 * ONE);
        IPoolManager(MANAGER).initialize(key, uint160(1.0512710e7 * (uint256(1) << 96) / 1e7));
        pools.add(key, Position(100, 1_000, 1e12, 0));
        pools.add(key, Position(-887_272, 887_272, 10_000, 0));
        AetherLenticular.Hop[] memory path = new AetherLenticular.Hop[](1);
        path[0] =
            AetherLenticular.Hop(AetherLenticular.Version.V4, address(USDC), address(AUSD), 777, 1);
        uint256 gain = _restoreBest(path, 500_000 * ONE);
        require(gain > 100 * ONE, "gain");
        uint256 price = _price(keccak256(abi.encode(key)));
        require(price >= 1e18 && price < 1.0102e18, "stops in front of the peg");
    }

    function _throughEth(bool buys) private pure returns (AetherLenticular.Hop[] memory path) {
        path = new AetherLenticular.Hop[](2);
        AetherLenticular.Version v3 = AetherLenticular.Version.V3;
        AetherLenticular.Version v4 = AetherLenticular.Version.V4;
        if (buys) {
            path[0] = AetherLenticular.Hop(v3, address(USDC), WETH, 500, 10);
            path[1] = AetherLenticular.Hop(v4, address(0), address(AUSD), 0, 1);
        } else {
            path[0] = AetherLenticular.Hop(v4, address(AUSD), address(0), 0, 1);
            path[1] = AetherLenticular.Hop(v3, WETH, address(USDC), 500, 10);
        }
    }

    function _restoreWholePool(bool buys) private returns (uint256) {
        AetherLenticular.Hop[] memory path = new AetherLenticular.Hop[](1);
        path[0] = AetherLenticular.Hop(
            AetherLenticular.Version.V4, buys ? address(USDC) : address(AUSD), buys ? address(AUSD) : address(USDC), 0, 1
        );
        return _restoreBest(path, 500_000 * ONE);
    }

    function _restoreBest(AetherLenticular.Hop[] memory path, uint256 most) private returns (uint256 gain) {
        uint256 best;
        uint256 step = most / 2;
        for (; step > ONE; step /= 2) if (_gainOf(path, best + step)) best += step;
        if (best == 0) return 0;
        uint256 before = USDC.balanceOf(address(fees));
        gain = keeper.restore(path, best, 0);
        eq(USDC.balanceOf(address(fees)) - before, gain, "gain is with the fees");
        _clean();
    }

    function _gainOf(AetherLenticular.Hop[] memory path, uint256 amount) private returns (bool ok) {
        uint256 state = vm.snapshotState();
        try keeper.restore(path, amount, 0) {
            ok = true;
        } catch {}
        vm.revertToState(state);
    }

    function _pays(uint256 gain) private {
        (uint256 forDividends, ) = fees.waiting(address(USDC));
        require(forDividends * 2 + 2 >= gain, "half of it for those who lock");
        fees.pay();
        (forDividends, ) = fees.waiting(address(USDC));
        eq(forDividends, 0, "taken in as aUSD");
    }

    function _trade(address tokenIn, address tokenOut, uint24 fee, int24 spacing, uint256 amount) private {
        _execute(tokenIn, tokenOut, amount, v4Leg(tokenIn, v4Hop(tokenOut, fee, spacing)));
    }

    function _execute(address tokenIn, address tokenOut, uint256 amount, AetherSwapFacet.Leg memory leg) private {
        AetherSwapFacet.SwapParams memory params =
            swap(tokenIn, tokenOut, amount, legs(leg), dust(), address(this));
        params.minAmountOut = 1;
        AetherSwapFacet(DIAMOND).execute{ value: tokenIn == address(0) ? amount : 0 }(params);
    }

    function _dollarPrice() private view returns (uint256) {
        return _price(keccak256(abi.encode(address(USDC), address(AUSD), 0, 1, address(0))));
    }

    function _ethPrice() private view returns (uint256) {
        return _price(keccak256(abi.encode(address(0), address(AUSD), 0, 1, address(0))));
    }

    function _price(bytes32 id) private view returns (uint256) {
        (uint160 root, , , ) = VIEW.getSlot0(id);
        require(root > 0, "no such pool");
        return (uint256(root) * 1e18 >> 96) * uint256(root) >> 96;
    }

    function _atPeg() private view {
        uint256 price = _dollarPrice();
        require(price > 0.999e18 && price < 1.001e18, "back at one for one");
    }

    function _clean() private view {
        eq(USDC.balanceOf(address(keeper)), 0, "USDC left");
        eq(AUSD.balanceOf(address(keeper)), 0, "aUSD left");
        eq(AETHER.balanceOf(address(keeper)), 0, "AETHER left");
        eq(IERC20V2(WETH).balanceOf(address(keeper)), 0, "WETH left");
        eq(address(keeper).balance, ethBefore, "ETH left");
        require(USDC.balanceOf(address(AUSD)) >= AUSD.totalSupply(), "aUSD backed");
    }

    receive() external payable {}
}
