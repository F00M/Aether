pragma solidity ^0.8.24;

import { IERC20V2, SafeTransferV2 } from "../diamond/libraries/LibAsset.sol";

interface IOwned {
    function owner() external view returns (address);
}

interface ILock {
    function lockedOf(address account) external view returns (uint256);
}

interface IPermitToken {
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

contract AetherStratus {
    using SafeTransferV2 for IERC20V2;

    struct Position {
        uint256 staked;
        uint256 weight;
        uint256 settledPerWeight;
        uint256 owed;
    }

    uint256 private constant SCALE = 1e18;

    address public immutable aether;
    IERC20V2 public immutable rewardToken;
    ILock public immutable lock;

    IERC20V2 public token;
    uint256 public period;
    uint256 public boostPerLock;

    uint256 public totalStaked;
    uint256 public totalWeight;

    uint256 private rate;
    uint256 private endsAt;
    uint256 private updatedAt;
    uint256 private perWeight;
    mapping(address => Position) private positions;

    event Opened(address indexed token, uint256 period);
    event BoostSet(uint256 boostPerLock);
    event Funded(address indexed account, uint256 amount, uint256 endsAt);
    event Staked(address indexed account, uint256 amount);
    event Unstaked(address indexed account, uint256 amount);
    event Claimed(address indexed account, uint256 amount);
    event Weighed(address indexed account, uint256 weight);

    error AlreadyOpen();
    error InvalidAddress();
    error InvalidToken();
    error InvalidPeriod();
    error InvalidBoost();
    error InvalidAmount();
    error NothingToClaim();
    error NotOwner();

    constructor(address aether_, address rewardToken_, address lock_) {
        if (aether_.code.length == 0 || lock_.code.length == 0) revert InvalidAddress();
        if (rewardToken_.code.length == 0) revert InvalidToken();
        aether = aether_;
        rewardToken = IERC20V2(rewardToken_);
        lock = ILock(lock_);
        period = type(uint256).max;
    }

    function open(address token_, uint256 period_, uint256 boostPerLock_) external {
        if (period != 0) revert AlreadyOpen();
        if (token_.code.length == 0 || token_ == address(rewardToken)) revert InvalidToken();
        if (period_ == 0 || period_ > 365 days) revert InvalidPeriod();
        token = IERC20V2(token_);
        period = period_;
        emit Opened(token_, period_);
        _setBoost(boostPerLock_);
    }

    function setBoost(uint256 boostPerLock_) external {
        if (msg.sender != IOwned(aether).owner()) revert NotOwner();
        _setBoost(boostPerLock_);
    }

    function fund(uint256 amount) external {
        if (amount == 0) revert InvalidAmount();
        _accrue();
        uint256 left = _left(endsAt);
        uint256 budget = left + amount * SCALE;
        uint256 length = period;
        if (left > 0 && budget / length < rate) length = budget / rate;
        rate = budget / length;
        endsAt = block.timestamp + length;

        emit Funded(msg.sender, amount, endsAt);
        rewardToken.safeTransferFrom(msg.sender, address(this), amount);
    }

    function stake(uint256 amount) public {
        if (amount == 0) revert InvalidAmount();
        Position storage position = _settle(msg.sender);
        totalStaked += amount;
        position.staked += amount;
        _weigh(msg.sender, position);

        emit Staked(msg.sender, amount);
        uint256 held = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), amount);
        if (token.balanceOf(address(this)) != held + amount) revert InvalidToken();
    }

    function stakeWithPermit(uint256 amount, uint256 deadline, uint8 v, bytes32 r, bytes32 s) external {
        try IPermitToken(address(token)).permit(msg.sender, address(this), amount, deadline, v, r, s) {} catch {}
        stake(amount);
    }

    function unstake(uint256 amount) public {
        Position storage position = _settle(msg.sender);
        if (amount == 0 || amount > position.staked) revert InvalidAmount();
        totalStaked -= amount;
        position.staked -= amount;
        _weigh(msg.sender, position);

        emit Unstaked(msg.sender, amount);
        token.safeTransfer(msg.sender, amount);
    }

    function claim() public {
        Position storage position = _settle(msg.sender);
        _weigh(msg.sender, position);
        uint256 amount = position.owed;
        if (amount == 0) revert NothingToClaim();
        position.owed = 0;

        emit Claimed(msg.sender, amount);
        rewardToken.safeTransfer(msg.sender, amount);
    }

    function exit() external {
        unstake(positions[msg.sender].staked);
        if (positions[msg.sender].owed > 0) claim();
    }

    function refresh(address[] calldata accounts) external {
        for (uint256 i; i < accounts.length; i++) _weigh(accounts[i], _settle(accounts[i]));
    }

    function stakedOf(address account) external view returns (uint256) {
        return positions[account].staked;
    }

    function weightOf(address account) external view returns (uint256 counted, uint256 current) {
        Position storage position = positions[account];
        return (position.weight, _weightOf(account, position.staked));
    }

    function earned(address account) external view returns (uint256) {
        (uint256 current, ) = _accrued();
        return _earned(positions[account], current);
    }

    function program() external view returns (uint256 perSecond, uint256 left, uint256 ends) {
        (, ends) = _accrued();
        left = _left(ends) / SCALE;
        perSecond = left > 0 ? rate / SCALE : 0;
    }

    function _setBoost(uint256 boostPerLock_) private {
        if (boostPerLock_ > type(uint128).max) revert InvalidBoost();
        boostPerLock = boostPerLock_;
        emit BoostSet(boostPerLock_);
    }

    function _accrue() private {
        (perWeight, endsAt) = _accrued();
        updatedAt = block.timestamp;
    }

    function _settle(address account) private returns (Position storage position) {
        _accrue();
        position = positions[account];
        position.owed = _earned(position, perWeight);
        position.settledPerWeight = perWeight;
    }

    function _weigh(address account, Position storage position) private {
        uint256 weight = _weightOf(account, position.staked);
        if (weight == position.weight) return;
        totalWeight = totalWeight - position.weight + weight;
        position.weight = weight;
        emit Weighed(account, weight);
    }

    function _weightOf(address account, uint256 staked) private view returns (uint256) {
        if (staked == 0) return 0;
        uint256 boosted = lock.lockedOf(account) * boostPerLock / SCALE;
        return staked + (boosted < staked ? boosted : staked);
    }

    function _accrued() private view returns (uint256 current, uint256 ends) {
        current = perWeight;
        ends = endsAt;
        if (ends <= updatedAt) return (current, ends);
        if (totalWeight == 0) return (current, ends + block.timestamp - updatedAt);
        uint256 until = block.timestamp < ends ? block.timestamp : ends;
        current += (until - updatedAt) * rate / totalWeight;
    }

    function _earned(Position storage position, uint256 current) private view returns (uint256) {
        return position.owed + position.weight * (current - position.settledPerWeight) / SCALE;
    }

    function _left(uint256 ends) private view returns (uint256) {
        return ends > block.timestamp ? (ends - block.timestamp) * rate : 0;
    }
}
