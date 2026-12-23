pragma solidity ^0.8.24;

import { IERC20V2, SafeTransferV2 } from "../diamond/libraries/LibAsset.sol";

contract AetherLock {
    using SafeTransferV2 for IERC20V2;

    struct Checkpoint {
        uint48 at;
        uint208 amount;
    }

    struct Unlock {
        uint48 availableAt;
        uint208 amount;
    }

    uint256 public constant UNLOCK_DELAY = 7 days;
    IERC20V2 public immutable token;

    mapping(address => Checkpoint[]) private accountHistory;
    mapping(address => Unlock) private unlocks;
    Checkpoint[] private totalHistory;

    event Locked(address indexed account, uint256 amount);
    event UnlockRequested(address indexed account, uint256 amount, uint256 availableAt);
    event UnlockCancelled(address indexed account, uint256 amount);
    event Withdrawn(address indexed account, uint256 amount);

    error InvalidToken();
    error InvalidAmount();
    error NothingUnlocking();
    error StillLocked(uint256 availableAt);
    error NotYetPast();

    constructor(address token_) {
        if (token_.code.length == 0) revert InvalidToken();
        token = IERC20V2(token_);
    }

    function lock(uint256 amount) external {
        if (amount == 0 || amount > type(uint208).max) revert InvalidAmount();
        _add(msg.sender, uint208(amount));
        emit Locked(msg.sender, amount);
        token.safeTransferFrom(msg.sender, address(this), amount);
    }

    function requestUnlock(uint256 amount) external {
        uint208 locked = _latest(accountHistory[msg.sender]);
        if (amount == 0 || amount > locked) revert InvalidAmount();

        Unlock memory current = unlocks[msg.sender];
        uint256 ready;
        if (current.amount > 0 && block.timestamp >= current.availableAt) {
            ready = current.amount;
            current.amount = 0;
        }
        current.amount += uint208(amount);
        current.availableAt = uint48(block.timestamp + UNLOCK_DELAY);
        unlocks[msg.sender] = current;
        _record(accountHistory[msg.sender], locked - uint208(amount));
        _record(totalHistory, _latest(totalHistory) - uint208(amount));

        emit UnlockRequested(msg.sender, amount, current.availableAt);
        if (ready > 0) _pay(msg.sender, ready);
    }

    function cancelUnlock() external {
        uint208 amount = unlocks[msg.sender].amount;
        if (amount == 0) revert NothingUnlocking();
        delete unlocks[msg.sender];
        _add(msg.sender, amount);
        emit UnlockCancelled(msg.sender, amount);
    }

    function withdraw() external {
        Unlock memory current = unlocks[msg.sender];
        if (current.amount == 0) revert NothingUnlocking();
        if (block.timestamp < current.availableAt) revert StillLocked(current.availableAt);
        delete unlocks[msg.sender];
        _pay(msg.sender, current.amount);
    }

    function lockedOf(address account) external view returns (uint256) {
        return _latest(accountHistory[account]);
    }

    function unlockOf(address account) external view returns (uint256 amount, uint256 availableAt) {
        Unlock memory current = unlocks[account];
        return (current.amount, current.availableAt);
    }

    function totalLocked() external view returns (uint256) {
        return _latest(totalHistory);
    }

    function lockedAt(address account, uint256 timestamp) external view returns (uint256) {
        return _at(accountHistory[account], timestamp);
    }

    function totalLockedAt(uint256 timestamp) external view returns (uint256) {
        return _at(totalHistory, timestamp);
    }

    function _add(address account, uint208 amount) private {
        _record(accountHistory[account], _latest(accountHistory[account]) + amount);
        _record(totalHistory, _latest(totalHistory) + amount);
    }

    function _pay(address account, uint256 amount) private {
        emit Withdrawn(account, amount);
        token.safeTransfer(account, amount);
    }

    function _record(Checkpoint[] storage history, uint208 amount) private {
        uint256 length = history.length;
        if (length > 0 && history[length - 1].at == block.timestamp) {
            history[length - 1].amount = amount;
        } else {
            history.push(Checkpoint(uint48(block.timestamp), amount));
        }
    }

    function _latest(Checkpoint[] storage history) private view returns (uint208) {
        uint256 length = history.length;
        return length == 0 ? 0 : history[length - 1].amount;
    }

    function _at(Checkpoint[] storage history, uint256 timestamp) private view returns (uint256) {
        if (timestamp >= block.timestamp) revert NotYetPast();
        uint256 low;
        uint256 high = history.length;
        while (low < high) {
            uint256 middle = (low + high) / 2;
            if (history[middle].at > timestamp) high = middle;
            else low = middle + 1;
        }
        return high == 0 ? 0 : history[high - 1].amount;
    }
}
