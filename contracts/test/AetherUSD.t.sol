pragma solidity ^0.8.24;

import { SafeTransferV2 } from "../src/diamond/libraries/LibAsset.sol";
import { AetherUSD } from "../src/usd/AetherUSD.sol";
import { MockUsdc } from "./utils/Mocks.sol";
import { SwapTest } from "./utils/SwapTest.sol";

contract AetherUSDTest is SwapTest {
    uint256 private constant ONE = 1e6;
    uint256 private constant START = 1_800_000_000;
    uint256 private constant KEY = 0xA11CE;
    bytes32 private constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    MockUsdc private usdc;
    AetherUSD private ausd;
    address private bob = address(0xB0B);

    function setUp() public {
        vm.warp(START);
        usdc = new MockUsdc(0, 6);
        ausd = new AetherUSD(address(usdc));
        address[2] memory accounts = [alice, mallory];
        for (uint256 i; i < accounts.length; i++) {
            usdc.mint(accounts[i], 100 * ONE);
            vm.prank(accounts[i]);
            usdc.approve(address(ausd), type(uint256).max);
        }
    }

    function test_oneInOneOut() public {
        require(keccak256(bytes(ausd.name())) == keccak256("Aether USD"), "name");
        require(keccak256(bytes(ausd.symbol())) == keccak256("aUSD"), "symbol");
        eq(ausd.decimals(), 6, "decimals");

        _mint(alice, alice, 40 * ONE);
        _mint(mallory, bob, 1);
        eq(usdc.balanceOf(alice), 60 * ONE, "paid");
        eq(ausd.balanceOf(alice), 40 * ONE, "minted");
        eq(ausd.balanceOf(bob), 1, "minted to another address");
        eq(ausd.balanceOf(mallory), 0, "payer holds nothing");
        eq(ausd.totalSupply(), 40 * ONE + 1, "supply");
        eq(usdc.balanceOf(address(ausd)), 40 * ONE + 1, "reserve");

        vm.prank(alice);
        ausd.redeem(alice, 15 * ONE);
        vm.prank(alice);
        ausd.redeem(bob, 25 * ONE);
        vm.prank(bob);
        ausd.redeem(bob, 1);
        eq(usdc.balanceOf(alice), 75 * ONE, "redeemed");
        eq(usdc.balanceOf(bob), 25 * ONE + 1, "redeemed to another address");
        eq(ausd.totalSupply(), 0, "nothing left");
        eq(usdc.balanceOf(address(ausd)), 0, "reserve empty");
    }

    function test_onlyTheHolderRedeems() public {
        _mint(alice, alice, 10 * ONE);
        vm.prank(mallory);
        vm.expectRevert(AetherUSD.InsufficientBalance.selector);
        ausd.redeem(mallory, 1);
        vm.prank(alice);
        vm.expectRevert(AetherUSD.InsufficientBalance.selector);
        ausd.redeem(alice, 10 * ONE + 1);

        vm.prank(alice);
        ausd.approve(mallory, 10 * ONE);
        vm.prank(mallory);
        vm.expectRevert(AetherUSD.InsufficientBalance.selector);
        ausd.redeem(mallory, 1);
    }

    function test_refusesWhatCannotWork() public {
        address[2] memory refused = [address(0), address(ausd)];
        _mint(alice, alice, ONE);
        vm.startPrank(alice);
        ausd.approve(alice, ONE);
        for (uint256 i; i < refused.length; i++) {
            vm.expectRevert(AetherUSD.InvalidRecipient.selector);
            ausd.mint(refused[i], ONE);
            vm.expectRevert(AetherUSD.InvalidRecipient.selector);
            ausd.redeem(refused[i], ONE);
            vm.expectRevert(AetherUSD.InvalidRecipient.selector);
            ausd.transfer(refused[i], ONE);
            vm.expectRevert(AetherUSD.InvalidRecipient.selector);
            ausd.transferFrom(alice, refused[i], ONE);
        }
        vm.expectRevert(AetherUSD.InvalidAmount.selector);
        ausd.mint(alice, 0);
        vm.expectRevert(AetherUSD.InvalidAmount.selector);
        ausd.redeem(alice, 0);
        vm.expectRevert(SafeTransferV2.TransferFailed.selector);
        ausd.mint(alice, 100 * ONE);
        vm.expectRevert(SafeTransferV2.TransferFailed.selector);
        ausd.mint(alice, type(uint256).max);
        vm.stopPrank();
        eq(ausd.totalSupply(), ONE, "nothing changed");

        address wrongDecimals = address(new MockUsdc(0, 18));
        vm.expectRevert(AetherUSD.InvalidToken.selector);
        new AetherUSD(wrongDecimals);
        vm.expectRevert(AetherUSD.InvalidToken.selector);
        new AetherUSD(address(0xBEEF));
    }

    function test_mintsNothingThatIsNotBacked() public {
        MockUsdc taxed = new MockUsdc(100, 6);
        AetherUSD other = new AetherUSD(address(taxed));
        taxed.mint(alice, 100 * ONE);
        vm.startPrank(alice);
        taxed.approve(address(other), type(uint256).max);
        vm.expectRevert(AetherUSD.Underbacked.selector);
        other.mint(alice, 10 * ONE);
        vm.stopPrank();
        eq(other.totalSupply(), 0, "supply");
        eq(taxed.balanceOf(alice), 100 * ONE, "nothing paid");
    }

    function test_extraUsdcMintsNothing() public {
        _mint(alice, alice, 10 * ONE);
        vm.prank(mallory);
        usdc.transfer(address(ausd), 5 * ONE);
        eq(ausd.totalSupply(), 10 * ONE, "supply");
        vm.prank(alice);
        ausd.redeem(alice, 10 * ONE);
        eq(usdc.balanceOf(alice), 100 * ONE, "still one to one");
    }

    function test_transfersAndAllowances() public {
        _mint(alice, alice, 10 * ONE);
        vm.prank(alice);
        require(ausd.transfer(bob, 3 * ONE), "transfer");
        vm.prank(alice);
        require(ausd.transfer(alice, 7 * ONE), "to oneself");
        eq(ausd.balanceOf(alice), 7 * ONE, "sender");
        eq(ausd.balanceOf(bob), 3 * ONE, "receiver");

        vm.prank(alice);
        require(ausd.approve(mallory, 2 * ONE), "approve");
        vm.startPrank(mallory);
        require(ausd.transferFrom(alice, bob, ONE), "transferFrom");
        eq(ausd.allowance(alice, mallory), ONE, "allowance used");
        vm.expectRevert(AetherUSD.InsufficientAllowance.selector);
        ausd.transferFrom(alice, mallory, ONE + 1);
        vm.stopPrank();

        vm.prank(alice);
        ausd.approve(mallory, type(uint256).max);
        vm.startPrank(mallory);
        ausd.transferFrom(alice, mallory, 6 * ONE);
        eq(ausd.allowance(alice, mallory), type(uint256).max, "unlimited stays");
        vm.expectRevert(AetherUSD.InsufficientBalance.selector);
        ausd.transferFrom(alice, mallory, 1);
        vm.stopPrank();
        eq(ausd.totalSupply(), 10 * ONE, "supply");
    }

    function test_permitWorksOnce() public {
        address owner = vm.addr(KEY);
        (uint8 v, bytes32 r, bytes32 s) = _signPermit(owner, bob, 5 * ONE, START);
        ausd.permit(owner, bob, 5 * ONE, START, v, r, s);
        eq(ausd.allowance(owner, bob), 5 * ONE, "allowance");
        eq(ausd.nonces(owner), 1, "nonce");
        vm.expectRevert(AetherUSD.InvalidSignature.selector);
        ausd.permit(owner, bob, 5 * ONE, START, v, r, s);
    }

    function test_permitRefusesTheWrongSignature() public {
        address owner = vm.addr(KEY);
        (uint8 v, bytes32 r, bytes32 s) = _signPermit(owner, bob, ONE, START);

        vm.expectRevert(AetherUSD.InvalidSignature.selector);
        ausd.permit(owner, mallory, ONE, START, v, r, s);
        vm.expectRevert(AetherUSD.InvalidSignature.selector);
        ausd.permit(owner, bob, ONE + 1, START, v, r, s);
        vm.expectRevert(AetherUSD.InvalidSignature.selector);
        ausd.permit(alice, bob, ONE, START, v, r, s);
        vm.expectRevert(AetherUSD.InvalidSignature.selector);
        ausd.permit(address(0), bob, ONE, START, 0, r, s);
        vm.warp(START + 1);
        vm.expectRevert(AetherUSD.PermitExpired.selector);
        ausd.permit(owner, bob, ONE, START, v, r, s);
        vm.warp(START);

        bytes32 domain = ausd.DOMAIN_SEPARATOR();
        vm.chainId(999);
        require(ausd.DOMAIN_SEPARATOR() != domain, "another chain, another domain");
        vm.expectRevert(AetherUSD.InvalidSignature.selector);
        ausd.permit(owner, bob, ONE, START, v, r, s);
        eq(ausd.nonces(owner), 0, "nothing used");
    }

    function test_mintInOneTransaction() public {
        vm.startPrank(alice);
        usdc.approve(address(ausd), 0);
        bytes32 signature = usdc.signatureOf(alice, address(ausd), 5 * ONE);
        ausd.mintWithPermit(bob, 5 * ONE, START, 27, signature, 0);
        eq(ausd.balanceOf(bob), 5 * ONE, "minted");

        vm.expectRevert(SafeTransferV2.TransferFailed.selector);
        ausd.mintWithPermit(bob, 5 * ONE, START, 27, signature, 0);

        signature = usdc.signatureOf(alice, address(ausd), 3 * ONE);
        vm.stopPrank();
        vm.prank(mallory);
        usdc.permit(alice, address(ausd), 3 * ONE, START, 27, signature, 0);
        vm.prank(mallory);
        ausd.mintWithPermit(mallory, ONE, START, 27, signature, 0);
        eq(usdc.balanceOf(mallory), 99 * ONE, "pays with their own");
        vm.prank(alice);
        ausd.mintWithPermit(alice, 3 * ONE, START, 27, signature, 0);
        eq(ausd.balanceOf(alice), 3 * ONE, "someone else sent the permit first");
    }

    function testFuzz_alwaysFullyBacked(uint256 seed) public {
        address[3] memory accounts = [alice, mallory, bob];
        vm.prank(bob);
        usdc.approve(address(ausd), type(uint256).max);
        for (uint256 step; step < 32; step++) {
            uint256 roll = uint256(keccak256(abi.encode(seed, step)));
            address from = accounts[roll % 3];
            address to = accounts[(roll >> 8) % 3];
            uint256 amount = (roll >> 16) % (60 * ONE);
            uint256 action = (roll >> 128) % 4;
            uint256 wealth = usdc.balanceOf(from) + ausd.balanceOf(from);
            vm.prank(from);
            if (action == 0) try ausd.mint(to, amount) {} catch {}
            else if (action == 1) try ausd.redeem(to, amount) {} catch {}
            else if (action == 2) try ausd.transfer(to, amount) {} catch {}
            else try ausd.redeem(to, ausd.balanceOf(from)) {} catch {}
            if (to == from) eq(usdc.balanceOf(from) + ausd.balanceOf(from), wealth, "nothing gained or lost");

            uint256 held;
            uint256 paid;
            for (uint256 i; i < accounts.length; i++) {
                held += ausd.balanceOf(accounts[i]);
                paid += usdc.balanceOf(accounts[i]);
            }
            eq(ausd.totalSupply(), held, "supply is what everyone holds");
            eq(usdc.balanceOf(address(ausd)), held, "backed one to one");
            eq(paid + held, 200 * ONE, "no dollar made or lost");
        }
        for (uint256 i; i < accounts.length; i++) {
            uint256 balance = ausd.balanceOf(accounts[i]);
            if (balance == 0) continue;
            vm.prank(accounts[i]);
            ausd.redeem(accounts[i], balance);
        }
        eq(usdc.balanceOf(address(ausd)), 0, "everyone can leave");
    }

    function _mint(address from, address to, uint256 amount) private {
        vm.prank(from);
        ausd.mint(to, amount);
    }

    function _signPermit(address owner, address spender, uint256 value, uint256 deadline)
        private
        view
        returns (uint8 v, bytes32 r, bytes32 s)
    {
        bytes32 message =
            keccak256(abi.encode(PERMIT_TYPEHASH, owner, spender, value, ausd.nonces(owner), deadline));
        return vm.sign(KEY, keccak256(abi.encodePacked("\x19\x01", ausd.DOMAIN_SEPARATOR(), message)));
    }
}
