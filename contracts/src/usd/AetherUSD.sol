pragma solidity ^0.8.24;

import { IERC20V2, SafeTransferV2 } from "../diamond/libraries/LibAsset.sol";

interface IUSDC {
    function decimals() external view returns (uint8);
    function permit(
        address owner,
        address spender,
        uint256 value,
        uint256 deadline,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}

contract AetherUSD {
    using SafeTransferV2 for IERC20V2;

    string public constant name = "Aether USD";
    string public constant symbol = "aUSD";
    uint8 public constant decimals = 6;

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    IERC20V2 public immutable usdc;
    uint256 private immutable initialChainId;
    bytes32 private immutable initialDomain;

    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    mapping(address => uint256) public nonces;

    event Transfer(address indexed from, address indexed to, uint256 amount);
    event Approval(address indexed owner, address indexed spender, uint256 amount);
    event Minted(address indexed account, address indexed to, uint256 amount);
    event Redeemed(address indexed account, address indexed to, uint256 amount);

    error InvalidToken();
    error InvalidAmount();
    error InvalidRecipient();
    error InvalidSignature();
    error InsufficientBalance();
    error InsufficientAllowance();
    error PermitExpired();
    error Underbacked();

    constructor(address usdc_) {
        if (usdc_.code.length == 0 || IUSDC(usdc_).decimals() != decimals) revert InvalidToken();
        usdc = IERC20V2(usdc_);
        initialChainId = block.chainid;
        initialDomain = _domain();
    }

    function mint(address to, uint256 amount) public {
        if (amount == 0) revert InvalidAmount();
        _checkRecipient(to);
        usdc.safeTransferFrom(msg.sender, address(this), amount);

        totalSupply += amount;
        balanceOf[to] += amount;
        if (usdc.balanceOf(address(this)) < totalSupply) revert Underbacked();

        emit Transfer(address(0), to, amount);
        emit Minted(msg.sender, to, amount);
    }

    function mintWithPermit(address to, uint256 amount, uint256 deadline, uint8 v, bytes32 r, bytes32 s) external {
        try IUSDC(address(usdc)).permit(msg.sender, address(this), amount, deadline, v, r, s) {} catch {}
        mint(to, amount);
    }

    function redeem(address to, uint256 amount) external {
        if (amount == 0) revert InvalidAmount();
        _checkRecipient(to);
        _debit(msg.sender, amount);
        totalSupply -= amount;

        emit Transfer(msg.sender, address(0), amount);
        emit Redeemed(msg.sender, to, amount);
        usdc.safeTransfer(to, amount);
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _move(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) {
            if (allowed < amount) revert InsufficientAllowance();
            allowance[from][msg.sender] = allowed - amount;
        }
        _move(from, to, amount);
        return true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        _approve(msg.sender, spender, amount);
        return true;
    }

    function permit(
        address owner,
        address spender,
        uint256 value,
        uint256 deadline,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external {
        if (block.timestamp > deadline) revert PermitExpired();
        bytes32 message = keccak256(abi.encode(PERMIT_TYPEHASH, owner, spender, value, nonces[owner]++, deadline));
        address signer = ecrecover(keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), message)), v, r, s);
        if (signer == address(0) || signer != owner) revert InvalidSignature();
        _approve(owner, spender, value);
    }

    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return block.chainid == initialChainId ? initialDomain : _domain();
    }

    function _move(address from, address to, uint256 amount) private {
        _checkRecipient(to);
        _debit(from, amount);
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
    }

    function _debit(address from, uint256 amount) private {
        uint256 balance = balanceOf[from];
        if (balance < amount) revert InsufficientBalance();
        balanceOf[from] = balance - amount;
    }

    function _approve(address owner, address spender, uint256 amount) private {
        allowance[owner][spender] = amount;
        emit Approval(owner, spender, amount);
    }

    function _checkRecipient(address to) private view {
        if (to == address(0) || to == address(this)) revert InvalidRecipient();
    }

    function _domain() private view returns (bytes32) {
        return keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256(bytes(name)), keccak256("1"), block.chainid, address(this))
        );
    }
}
