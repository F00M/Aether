pragma solidity ^0.8.24;

import { IERC20V2 } from "../src/diamond/libraries/LibAsset.sol";
import { AetherLock } from "../src/lock/AetherLock.sol";
import { AetherCumulus } from "../src/stake/AetherCumulus.sol";
import { AetherUSD } from "../src/usd/AetherUSD.sol";
import { SwapTest } from "./utils/SwapTest.sol";

interface IPairRouter {
    function factory() external view returns (address);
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

interface IPairFactory {
    function getPair(address tokenA, address tokenB) external view returns (address);
}

interface IPairToken is IERC20V2 {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function nonces(address owner) external view returns (uint256);
}

contract AetherCumulusForkTest is SwapTest {
    IERC20V2 private constant USDC = IERC20V2(0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238);
    IERC20V2 private constant AETHER = IERC20V2(0xF3B4326b6Ca2E50C5eE7c82F3aEA3A357aAe262A);
    AetherLock private constant LOCK = AetherLock(0x35ca009e59C673bCfBD7F36d7Ae899e7D4d5FeD0);
    IPairRouter private constant V2_ROUTER = IPairRouter(0xeE567Fe1712Faf6149d80dA1E6934E354124CfE3);
    address private constant USDC_HOLDER = 0x72e46e15ef83c896de44B1874B4AF7dDAB5b4F74;
    address private constant AETHER_HOLDER = 0xC0ffe8d7A16051eEf120C0A0D610b66e51bedd48;
    bytes32 private constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");
    uint256 private constant KEY = uint256(keccak256("staking fork test"));
    uint256 private constant ONE = 1e6;
    uint256 private constant PERIOD = 30 days;
    uint256 private constant BUDGET = 3_000 ether;

    AetherUSD private ausd;
    address private owner;

    function setUp() public {
        forkSepolia();
        ausd = new AetherUSD(address(USDC));
        owner = vm.addr(KEY);
        vm.prank(USDC_HOLDER);
        USDC.transfer(owner, 20_000 * ONE);
        vm.startPrank(owner);
        USDC.approve(address(ausd), type(uint256).max);
        ausd.mint(owner, 20_000 * ONE);
        vm.stopPrank();
        vm.startPrank(AETHER_HOLDER);
        AETHER.transfer(address(this), BUDGET);
        AETHER.transfer(owner, 7_500 ether);
        vm.stopPrank();
    }

    function test_realTokensFromStakeToUsdc() public {
        AetherCumulus staking = _staking(address(ausd));
        (uint8 v, bytes32 r, bytes32 s) = _signPermit(address(ausd), address(staking), 20_000 * ONE);
        vm.startPrank(owner);
        staking.stakeWithPermit(20_000 * ONE, block.timestamp, v, r, s);
        eq(ausd.balanceOf(owner), 0, "staked");

        uint256 before = AETHER.balanceOf(owner);
        uint256 end = block.timestamp + PERIOD;
        vm.warp(end - 20 days);
        uint256 owed = staking.earned(owner);
        require(owed > 999 ether && owed <= 1_000 ether, "a third");
        staking.claim();
        eq(AETHER.balanceOf(owner) - before, owed, "real AETHER received");
        AETHER.approve(address(LOCK), owed);
        LOCK.lock(owed);
        eq(LOCK.lockedOf(owner), owed, "and locked for the fee discount");

        vm.warp(end);
        staking.exit();
        ausd.redeem(owner, 20_000 * ONE);
        vm.stopPrank();
        eq(USDC.balanceOf(owner), 20_000 * ONE, "back to USDC one to one");
        require(AETHER.balanceOf(address(staking)) < 1e9, "budget paid out");
    }

    function test_poolTokensCanBeStakedToo() public {
        vm.startPrank(owner);
        ausd.approve(address(V2_ROUTER), 10_000 * ONE);
        AETHER.approve(address(V2_ROUTER), 7_500 ether);
        (, , uint256 liquidity) = V2_ROUTER.addLiquidity(
            address(ausd), address(AETHER), 10_000 * ONE, 7_500 ether, 0, 0, owner, block.timestamp
        );
        vm.stopPrank();
        address pair = IPairFactory(V2_ROUTER.factory()).getPair(address(ausd), address(AETHER));

        AetherCumulus staking = _staking(pair);
        (uint8 v, bytes32 r, bytes32 s) = _signPermit(pair, address(staking), liquidity);
        vm.startPrank(owner);
        staking.stakeWithPermit(liquidity, block.timestamp, v, r, s);
        eq(IERC20V2(pair).balanceOf(address(staking)), liquidity, "pool tokens held");
        vm.warp(block.timestamp + PERIOD);
        uint256 before = AETHER.balanceOf(owner);
        staking.exit();
        vm.stopPrank();
        eq(IERC20V2(pair).balanceOf(owner), liquidity, "pool tokens back");
        uint256 paid = AETHER.balanceOf(owner) - before;
        require(paid <= BUDGET && BUDGET - paid < 1e9, "the whole budget");
    }

    function _staking(address token) private returns (AetherCumulus staking) {
        staking = new AetherCumulus(token, address(AETHER), PERIOD);
        AETHER.approve(address(staking), BUDGET);
        staking.fund(BUDGET);
    }

    function _signPermit(address token, address spender, uint256 value)
        private
        view
        returns (uint8 v, bytes32 r, bytes32 s)
    {
        bytes32 message = keccak256(
            abi.encode(PERMIT_TYPEHASH, owner, spender, value, IPairToken(token).nonces(owner), block.timestamp)
        );
        return vm.sign(KEY, keccak256(abi.encodePacked("\x19\x01", IPairToken(token).DOMAIN_SEPARATOR(), message)));
    }
}
