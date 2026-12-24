pragma solidity ^0.8.24;

import { IERC20V2, SafeTransferV2 } from "../diamond/libraries/LibAsset.sol";

interface ILockHistory {
    function lockedAt(address account, uint256 timestamp) external view returns (uint256);
    function totalLockedAt(uint256 timestamp) external view returns (uint256);
}

contract AetherNimbus {
    using SafeTransferV2 for IERC20V2;

    struct Round {
        uint48 start;
        uint208 amount;
        uint256 totalLocked;
    }

    struct Cursor {
        uint48 round;
        uint208 counted;
    }

    IERC20V2 public immutable token;
    ILockHistory public immutable lock;
    uint256 public immutable period;

    Round[] private rounds;
    mapping(address => Cursor) private cursors;

    event Funded(address indexed account, uint256 indexed start, uint256 amount);
    event Claimed(address indexed account, uint256 amount);

    error InvalidToken();
    error InvalidLock();
    error InvalidPeriod();
    error InvalidAmount();
    error NothingLocked();
    error NothingToClaim();

    constructor(address token_, address lock_, uint256 period_) {
        if (token_.code.length == 0) revert InvalidToken();
        if (lock_.code.length == 0) revert InvalidLock();
        if (period_ == 0 || period_ > 365 days) revert InvalidPeriod();
        token = IERC20V2(token_);
        lock = ILockHistory(lock_);
        period = period_;
    }

    function fund(uint256 amount) external {
        if (amount == 0 || amount > type(uint128).max) revert InvalidAmount();
        uint256 start = currentStart();
        uint256 count = rounds.length;

        if (count > 0 && rounds[count - 1].start == start) {
            rounds[count - 1].amount += uint208(amount);
        } else {
            uint256 totalLocked = lock.totalLockedAt(start - 1);
            if (totalLocked == 0) revert NothingLocked();
            rounds.push(Round(uint48(start), uint208(amount), totalLocked));
        }

        emit Funded(msg.sender, start, amount);
        token.safeTransferFrom(msg.sender, address(this), amount);
    }

    function claim(uint256 limit) external returns (uint256 amount) {
        Cursor memory from = cursors[msg.sender];
        Cursor memory to;
        (amount, to) = _due(msg.sender, from, limit);
        if (to.round == from.round && to.counted == from.counted) revert NothingToClaim();
        cursors[msg.sender] = to;

        emit Claimed(msg.sender, amount);
        token.safeTransfer(msg.sender, amount);
    }

    function claimable(address account, uint256 limit) external view returns (uint256 amount) {
        (amount,) = _due(account, cursors[account], limit);
    }

    function roundCount() external view returns (uint256) {
        return rounds.length;
    }

    function roundAt(uint256 index) public view returns (uint256 start, uint256 amount, uint256 totalLocked) {
        Round memory round = rounds[index];
        return (round.start, round.amount, round.totalLocked);
    }

    function lastRound() external view returns (uint256 start, uint256 amount, uint256 totalLocked) {
        uint256 count = rounds.length;
        if (count > 0) return roundAt(count - 1);
    }

    function currentStart() public view returns (uint256) {
        return block.timestamp - block.timestamp % period;
    }

    function _due(
        address account,
        Cursor memory from,
        uint256 limit
    ) private view returns (uint256 amount, Cursor memory to) {
        to = Cursor(from.round, from.counted);
        uint256 count = rounds.length;
        uint256 end = limit < count - from.round ? from.round + limit : count;

        for (uint256 i = from.round; i < end; i++) {
            Round memory round = rounds[i];
            uint256 fresh = i == from.round ? round.amount - from.counted : round.amount;
            if (fresh > 0) amount += fresh * lock.lockedAt(account, round.start - 1) / round.totalLocked;
            to = i + 1 < count ? Cursor(uint48(i + 1), 0) : Cursor(uint48(i), round.amount);
        }
    }
}
