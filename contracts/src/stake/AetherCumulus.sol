pragma solidity ^0.8.24;

import { IERC20V2, SafeTransferV2 } from "../diamond/libraries/LibAsset.sol";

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

contract AetherCumulus {
    using SafeTransferV2 for IERC20V2;

    uint256 private constant SCALE = 1e18;

    IERC20V2 public immutable token;
    IERC20V2 public immutable rewardToken;
    uint256 public immutable period;

    uint256 public totalStaked;
    mapping(address => uint256) public stakedOf;

    uint256 private rate;
    uint256 private endsAt;
    uint256 private updatedAt;
    uint256 private perToken;
    mapping(address => uint256) private settledPerToken;
    mapping(address => uint256) private owed;

    event Funded(address indexed account, uint256 amount, uint256 endsAt);
    event Staked(address indexed account, uint256 amount);
    event Unstaked(address indexed account, uint256 amount);
    event Claimed(address indexed account, uint256 amount);

    error InvalidToken();
    error InvalidPeriod();
    error InvalidAmount();
    error NothingToClaim();
    error RateWouldDrop();

    constructor(address token_, address rewardToken_, uint256 period_) {
        if (token_.code.length == 0 || rewardToken_.code.length == 0 || token_ == rewardToken_) revert InvalidToken();
        if (period_ == 0 || period_ > 365 days) revert InvalidPeriod();
        token = IERC20V2(token_);
        rewardToken = IERC20V2(rewardToken_);
        period = period_;
    }

    function fund(uint256 amount) external {
        if (amount == 0) revert InvalidAmount();
        _settle(address(0));
        uint256 left = _left(endsAt);
        uint256 next = (left + amount * SCALE) / period;
        if (left > 0 && next < rate) revert RateWouldDrop();
        rate = next;
        endsAt = block.timestamp + period;

        emit Funded(msg.sender, amount, endsAt);
        rewardToken.safeTransferFrom(msg.sender, address(this), amount);
    }

    function stake(uint256 amount) public {
        if (amount == 0) revert InvalidAmount();
        _settle(msg.sender);
        totalStaked += amount;
        stakedOf[msg.sender] += amount;

        emit Staked(msg.sender, amount);
        token.safeTransferFrom(msg.sender, address(this), amount);
    }

    function stakeWithPermit(uint256 amount, uint256 deadline, uint8 v, bytes32 r, bytes32 s) external {
        try IPermitToken(address(token)).permit(msg.sender, address(this), amount, deadline, v, r, s) {} catch {}
        stake(amount);
    }

    function unstake(uint256 amount) public {
        uint256 staked = stakedOf[msg.sender];
        if (amount == 0 || amount > staked) revert InvalidAmount();
        _settle(msg.sender);
        totalStaked -= amount;
        stakedOf[msg.sender] = staked - amount;

        emit Unstaked(msg.sender, amount);
        token.safeTransfer(msg.sender, amount);
    }

    function claim() public {
        _settle(msg.sender);
        uint256 amount = owed[msg.sender];
        if (amount == 0) revert NothingToClaim();
        owed[msg.sender] = 0;

        emit Claimed(msg.sender, amount);
        rewardToken.safeTransfer(msg.sender, amount);
    }

    function exit() external {
        unstake(stakedOf[msg.sender]);
        if (owed[msg.sender] > 0) claim();
    }

    function earned(address account) external view returns (uint256) {
        (uint256 current, ) = _accrued();
        return _earned(account, current);
    }

    function program() external view returns (uint256 perSecond, uint256 left, uint256 ends) {
        (, ends) = _accrued();
        left = _left(ends) / SCALE;
        perSecond = left > 0 ? rate / SCALE : 0;
    }

    function _settle(address account) private {
        (perToken, endsAt) = _accrued();
        updatedAt = block.timestamp;
        if (account == address(0)) return;
        owed[account] = _earned(account, perToken);
        settledPerToken[account] = perToken;
    }

    function _accrued() private view returns (uint256 current, uint256 ends) {
        current = perToken;
        ends = endsAt;
        if (ends <= updatedAt) return (current, ends);
        if (totalStaked == 0) return (current, ends + block.timestamp - updatedAt);
        uint256 until = block.timestamp < ends ? block.timestamp : ends;
        current += (until - updatedAt) * rate / totalStaked;
    }

    function _earned(address account, uint256 current) private view returns (uint256) {
        return owed[account] + stakedOf[account] * (current - settledPerToken[account]) / SCALE;
    }

    function _left(uint256 ends) private view returns (uint256) {
        return ends > block.timestamp ? (ends - block.timestamp) * rate : 0;
    }
}
