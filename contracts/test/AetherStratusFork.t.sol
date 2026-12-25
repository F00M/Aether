pragma solidity ^0.8.24;

import { IERC20V2 } from "../src/diamond/libraries/LibAsset.sol";
import { AetherLock } from "../src/lock/AetherLock.sol";
import { AetherStratus } from "../src/stake/AetherStratus.sol";
import { AetherStratusProxy } from "../src/upgrade/AetherStratusProxy.sol";
import { AetherZephyr } from "../src/upgrade/AetherZephyr.sol";
import { NextStratus } from "./utils/StratusTest.sol";
import { SwapTest } from "./utils/SwapTest.sol";

interface IOwnedDiamond {
    function owner() external view returns (address);
    function transferOwnership(address to) external;
    function acceptOwnership() external;
}

interface IPairMaker {
    function factory() external view returns (address);
    function getPair(address tokenA, address tokenB) external view returns (address);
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

interface ISigned is IERC20V2 {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function mint(address to, uint256 amount) external;
}

contract AetherStratusForkTest is SwapTest {
    IOwnedDiamond private constant DIAMOND = IOwnedDiamond(0xD21D6bCF47e8b7a0611C0d1d2f718c94B0aC3334);
    IERC20V2 private constant USDC = IERC20V2(0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238);
    IERC20V2 private constant AETHER = IERC20V2(0xF3B4326b6Ca2E50C5eE7c82F3aEA3A357aAe262A);
    ISigned private constant AUSD = ISigned(0x32b7C60Bf4E933eAbb8A92DE745cfE02b98E3d5F);
    AetherLock private constant LOCK = AetherLock(0x35ca009e59C673bCfBD7F36d7Ae899e7D4d5FeD0);
    IPairMaker private constant ROUTER = IPairMaker(0xeE567Fe1712Faf6149d80dA1E6934E354124CfE3);
    address private constant USDC_HOLDER = 0x72e46e15ef83c896de44B1874B4AF7dDAB5b4F74;
    bytes32 private constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");
    uint256 private constant KEY = uint256(keccak256("stratus fork test"));
    uint256 private constant ONE = 1e6;
    uint256 private constant PERIOD = 30 days;
    uint256 private constant DELAY = 10 minutes;
    uint256 private constant BUDGET = 1_000_000 ether;
    uint256 private constant BOOST = 1e12;

    AetherZephyr private zephyr;
    AetherStratus private staking;
    ISigned private pair;
    address private me;
    address private other = address(0xB0B);
    uint256 private mine;

    function setUp() public {
        forkSepolia();
        me = vm.addr(KEY);
        AetherStratus implementation = new AetherStratus(address(DIAMOND), address(AETHER), address(LOCK));
        zephyr = new AetherZephyr(address(DIAMOND), address(implementation), DELAY);

        vm.prank(USDC_HOLDER);
        USDC.transfer(address(this), 2_000 * ONE);
        USDC.approve(address(AUSD), type(uint256).max);
        AUSD.mint(address(this), 2_000 * ONE);
        vm.startPrank(DIAMOND.owner());
        AETHER.transfer(address(this), BUDGET + 1_000 ether);
        AETHER.transfer(me, 1_000 ether);
        vm.stopPrank();
        AUSD.approve(address(ROUTER), type(uint256).max);
        AETHER.approve(address(ROUTER), type(uint256).max);
        (, , mine) = ROUTER.addLiquidity(
            address(AUSD), address(AETHER), 420 * ONE, 100 ether, 0, 0, me, block.timestamp
        );
        ROUTER.addLiquidity(address(AUSD), address(AETHER), 420 * ONE, 100 ether, 0, 0, other, block.timestamp);
        pair = ISigned(IPairMaker(ROUTER.factory()).getPair(address(AUSD), address(AETHER)));

        bytes memory data = abi.encodeCall(AetherStratus.open, (address(pair), PERIOD, BOOST));
        staking = AetherStratus(address(new AetherStratusProxy(address(zephyr), data)));
        AETHER.approve(address(staking), BUDGET);
        staking.fund(BUDGET);
    }

    function test_realPoolTokensRealLockAndAnUpgradeInBetween() public {
        uint256 start = block.timestamp;
        vm.startPrank(me);
        AETHER.approve(address(LOCK), 1_000 ether);
        LOCK.lock(100 ether);
        (uint8 v, bytes32 r, bytes32 s) = _signPermit(mine);
        staking.stakeWithPermit(mine, start, v, r, s);
        vm.stopPrank();
        uint256 theirs = pair.balanceOf(other);
        vm.startPrank(other);
        pair.approve(address(staking), theirs);
        staking.stake(theirs);
        vm.stopPrank();
        (uint256 counted, ) = staking.weightOf(me);
        eq(counted, mine * 2 < mine + 100e12 ? mine * 2 : mine + 100e12, "boosted by the real lock");

        address fresh = address(new NextStratus(address(DIAMOND), address(AETHER), address(LOCK)));
        vm.prank(mallory);
        vm.expectRevert(AetherZephyr.NotOwner.selector);
        zephyr.propose(fresh);
        address owner = DIAMOND.owner();
        vm.prank(owner);
        zephyr.propose(fresh);
        vm.warp(start + 10 days);
        uint256 before = staking.earned(me);
        uint256 beforeTheirs = staking.earned(other);
        vm.prank(owner);
        zephyr.upgrade();
        eq(NextStratus(address(staking)).generation(), 2, "upgraded");
        eq(staking.earned(me), before, "rewards kept");
        eq(staking.earned(other), beforeTheirs, "theirs too");
        eq(staking.stakedOf(me), mine, "stake kept");
        uint256 total = before + beforeTheirs;
        require(total <= BUDGET / 3 && total > BUDGET / 3 - 1e12, "a third of the budget");
        eq(before / 1e15, total * counted / (counted + theirs) / 1e15, "shared by weight");

        vm.warp(start + PERIOD);
        uint256 had = AETHER.balanceOf(me);
        vm.prank(me);
        staking.exit();
        vm.prank(other);
        staking.exit();
        eq(pair.balanceOf(me), mine, "pool tokens back");
        eq(pair.balanceOf(other), theirs, "theirs as well");
        uint256 paid = AETHER.balanceOf(me) - had + AETHER.balanceOf(other);
        require(paid <= BUDGET && BUDGET - paid < 1e12, "the whole budget");
    }

    function test_theBeaconFollowsTheDiamondsOwner() public {
        address owner = DIAMOND.owner();
        vm.prank(owner);
        DIAMOND.transferOwnership(alice);
        vm.prank(alice);
        vm.expectRevert(AetherStratus.NotOwner.selector);
        staking.setBoost(0);
        vm.prank(alice);
        DIAMOND.acceptOwnership();
        vm.prank(owner);
        vm.expectRevert(AetherStratus.NotOwner.selector);
        staking.setBoost(0);
        vm.prank(alice);
        staking.setBoost(0);
        eq(staking.boostPerLock(), 0, "the new owner decides");
    }

    function _signPermit(uint256 value) private view returns (uint8 v, bytes32 r, bytes32 s) {
        bytes32 message = keccak256(abi.encode(PERMIT_TYPEHASH, me, address(staking), value, 0, block.timestamp));
        return vm.sign(KEY, keccak256(abi.encodePacked("\x19\x01", pair.DOMAIN_SEPARATOR(), message)));
    }
}
