pragma solidity ^0.8.24;

import { AetherSwapFacet } from "../diamond/facets/AetherSwapFacet.sol";
import { IERC20V2, IWETH9V2, SafeTransferV2 } from "../diamond/libraries/LibAsset.sol";

interface IOwned {
    function owner() external view returns (address);
}

interface IDividends {
    function token() external view returns (address);
    function fund(uint256 amount) external;
}

interface IMintedFromUsdc {
    function usdc() external view returns (address);
    function mint(address to, uint256 amount) external;
}

contract AetherCirrus {
    using SafeTransferV2 for IERC20V2;

    struct Sales {
        uint48 at;
        uint208 brought;
        uint256 sold;
    }

    struct Stream {
        uint160 ready;
        uint48 updatedAt;
        uint48 endsAt;
    }

    uint256 private constant BPS = 10_000;
    uint256 public constant PRICE_MEMORY = 3 days;
    uint256 public constant MAX_DROP_BPS = 1_000;

    address public immutable aether;
    IDividends public immutable dividends;
    IERC20V2 public immutable ausd;
    IERC20V2 public immutable usdc;
    IWETH9V2 public immutable weth;
    address public immutable treasury;
    uint256 public immutable dividendBps;
    uint256 public immutable spread;

    address public operator;
    bool private entered;
    Stream private stream;
    mapping(address => uint256) private held;
    mapping(address => Sales) private sales;

    event Shared(address indexed token, uint256 toDividends, uint256 toTreasury);
    event Converted(address indexed token, uint256 amountIn, uint256 amountOut);
    event Paid(uint256 amount);
    event OperatorSet(address indexed operator);

    error InvalidAddress();
    error InvalidShare();
    error InvalidSpread();
    error InvalidSwap();
    error NotOwner();
    error NotOperator();
    error NothingToPay();
    error PriceTooLow();
    error Reentered();
    error ApprovalFailed();

    modifier nonReentrant() {
        if (entered) revert Reentered();
        entered = true;
        _;
        entered = false;
    }

    constructor(
        address aether_,
        address dividends_,
        address weth_,
        address treasury_,
        uint256 dividendBps_,
        uint256 spread_
    ) {
        if (aether_.code.length == 0 || dividends_.code.length == 0 || weth_.code.length == 0) revert InvalidAddress();
        if (treasury_ == address(0) || treasury_ == address(this)) revert InvalidAddress();
        if (dividendBps_ == 0 || dividendBps_ > BPS) revert InvalidShare();
        if (spread_ == 0 || spread_ > 365 days) revert InvalidSpread();
        aether = aether_;
        dividends = IDividends(dividends_);
        ausd = IERC20V2(IDividends(dividends_).token());
        usdc = IERC20V2(IMintedFromUsdc(address(ausd)).usdc());
        weth = IWETH9V2(weth_);
        treasury = treasury_;
        dividendBps = dividendBps_;
        spread = spread_;
        ausd.approve(dividends_, type(uint256).max);
        usdc.approve(address(ausd), type(uint256).max);
    }

    receive() external payable {}

    function setOperator(address operator_) external {
        if (msg.sender != IOwned(aether).owner()) revert NotOwner();
        operator = operator_;
        emit OperatorSet(operator_);
    }

    function pay() external nonReentrant returns (uint256 amount) {
        uint256 fromUsdc = _share(address(usdc));
        uint256 fresh = _share(address(ausd)) - held[address(ausd)] + fromUsdc;
        _hold(address(usdc), 0);
        if (fromUsdc > 0) IMintedFromUsdc(address(ausd)).mint(address(this), fromUsdc);
        _add(fresh);

        amount = stream.ready;
        if (amount == 0) {
            if (fresh == 0) revert NothingToPay();
            return 0;
        }
        stream.ready = 0;
        held[address(ausd)] -= amount;
        emit Paid(amount);
        dividends.fund(amount);
    }

    function convert(AetherSwapFacet.SwapParams calldata params) external nonReentrant returns (uint256 amountOut) {
        if (msg.sender != operator) revert NotOperator();
        address token = params.tokenIn;
        if (token == address(0) || token == address(usdc) || token == address(ausd)) revert InvalidSwap();
        if (params.tokenOut != address(ausd) || params.recipient != address(this)) revert InvalidSwap();
        if (params.minAmountOut == 0) revert InvalidSwap();

        uint256 available = _share(token);
        if (params.amountIn > available) revert InvalidSwap();

        uint256 tokenBefore = IERC20V2(token).balanceOf(address(this));
        uint256 ausdBefore = ausd.balanceOf(address(this));
        _approve(token, params.amountIn);
        AetherSwapFacet(aether).execute(params);
        uint256 spent = tokenBefore - IERC20V2(token).balanceOf(address(this));
        amountOut = ausd.balanceOf(address(this)) - ausdBefore;

        _recordSale(token, spent, amountOut);
        _hold(token, available - spent);
        emit Converted(token, spent, amountOut);
        _add(amountOut);
    }

    function share(address token) external nonReentrant {
        uint256 forDividends = _share(token);
        if (token == address(ausd)) _add(forDividends - held[token]);
        else _hold(token, forDividends);
    }

    function waiting(address token) external view returns (uint256 forDividends, uint256 forTreasury) {
        uint256 balance = IERC20V2(token).balanceOf(address(this));
        if (token == address(weth)) balance += address(this).balance;
        (forDividends, forTreasury) = _split(token, balance);
    }

    function payments() external view returns (uint256 due, uint256 left, uint256 endsAt) {
        (due, left) = _streamed();
        endsAt = stream.endsAt;
    }

    function leastFor(address token, uint256 amount) external view returns (uint256) {
        (uint256 sold, uint256 brought, uint256 left) = _recent(token);
        return _least(amount, sold, brought, left);
    }

    function _add(uint256 amount) private {
        (uint256 due, uint256 left) = _streamed();
        uint256 remaining = stream.endsAt > block.timestamp ? stream.endsAt - block.timestamp : 0;
        if (left + amount > 0) remaining = (left * remaining + amount * spread) / (left + amount);
        stream = Stream(uint160(due), uint48(block.timestamp), uint48(block.timestamp + remaining));
        held[address(ausd)] += amount;
    }

    function _streamed() private view returns (uint256 due, uint256 left) {
        Stream memory current = stream;
        left = held[address(ausd)] - current.ready;
        uint256 released = block.timestamp < current.endsAt
            ? left * (block.timestamp - current.updatedAt) / (current.endsAt - current.updatedAt)
            : left;
        return (current.ready + released, left - released);
    }

    function _recordSale(address token, uint256 amount, uint256 amountOut) private {
        (uint256 sold, uint256 brought, uint256 left) = _recent(token);
        if (amountOut < _least(amount, sold, brought, left)) revert PriceTooLow();
        sales[token] = Sales(uint48(block.timestamp), uint208(brought + amountOut), sold + amount);
    }

    function _recent(address token) private view returns (uint256 sold, uint256 brought, uint256 left) {
        Sales memory last = sales[token];
        uint256 age = block.timestamp - last.at;
        if (age >= PRICE_MEMORY) return (0, 0, 0);
        left = PRICE_MEMORY - age;
        sold = last.sold * left / PRICE_MEMORY;
        brought = last.brought * left / PRICE_MEMORY;
    }

    function _least(uint256 amount, uint256 sold, uint256 brought, uint256 left) private pure returns (uint256) {
        if (brought == 0) return 0;
        uint256 part = left * (BPS - MAX_DROP_BPS);
        return brought * amount * part / ((sold + amount) * PRICE_MEMORY * BPS - amount * part);
    }

    function _share(address token) private returns (uint256 forDividends) {
        if (token == address(weth) && address(this).balance > 0) weth.deposit{ value: address(this).balance }();
        uint256 forTreasury;
        (forDividends, forTreasury) = _split(token, IERC20V2(token).balanceOf(address(this)));
        if (forTreasury == 0) return forDividends;
        emit Shared(token, forDividends - held[token], forTreasury);
        IERC20V2(token).safeTransfer(treasury, forTreasury);
    }

    function _split(address token, uint256 balance) private view returns (uint256 forDividends, uint256 forTreasury) {
        uint256 already = held[token];
        if (balance <= already) return (balance, 0);
        uint256 fresh = balance - already;
        uint256 kept = fresh * dividendBps / BPS;
        return (already + kept, fresh - kept);
    }

    function _hold(address token, uint256 amount) private {
        if (held[token] != amount) held[token] = amount;
    }

    function _approve(address token, uint256 amount) private {
        (bool ok, bytes memory data) = token.call(abi.encodeWithSelector(IERC20V2.approve.selector, aether, amount));
        if (!ok || (data.length > 0 && !abi.decode(data, (bool)))) revert ApprovalFailed();
    }
}
