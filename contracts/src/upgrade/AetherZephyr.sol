pragma solidity ^0.8.24;

interface IOwned {
    function owner() external view returns (address);
}

contract AetherZephyr {
    uint256 public constant WINDOW = 14 days;

    address public immutable aether;
    uint256 public immutable delay;

    address public implementation;
    address public pending;
    uint256 public readyAt;

    event Proposed(address indexed implementation, uint256 readyAt);
    event Cancelled(address indexed implementation);
    event Upgraded(address indexed implementation);

    error InvalidAddress();
    error InvalidDelay();
    error InvalidImplementation();
    error NotOwner();
    error NothingPending();
    error TooEarly(uint256 readyAt);
    error TooLate();

    modifier onlyOwner() {
        if (msg.sender != IOwned(aether).owner()) revert NotOwner();
        _;
    }

    constructor(address aether_, address implementation_, uint256 delay_) {
        if (aether_.code.length == 0) revert InvalidAddress();
        if (implementation_.code.length == 0) revert InvalidImplementation();
        if (delay_ == 0 || delay_ > 30 days) revert InvalidDelay();
        aether = aether_;
        delay = delay_;
        implementation = implementation_;
        emit Upgraded(implementation_);
    }

    function propose(address next) external onlyOwner {
        if (next.code.length == 0 || next == implementation) revert InvalidImplementation();
        pending = next;
        readyAt = block.timestamp + delay;
        emit Proposed(next, readyAt);
    }

    function cancel() external onlyOwner {
        address next = _take();
        emit Cancelled(next);
    }

    function upgrade() external onlyOwner {
        uint256 from = readyAt;
        address next = _take();
        if (block.timestamp < from) revert TooEarly(from);
        if (block.timestamp > from + WINDOW) revert TooLate();
        implementation = next;
        emit Upgraded(next);
    }

    function _take() private returns (address next) {
        next = pending;
        if (next == address(0)) revert NothingPending();
        pending = address(0);
        readyAt = 0;
    }
}
