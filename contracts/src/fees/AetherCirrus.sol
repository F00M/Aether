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

    uint256 private constant BPS = 10_000;

    address public immutable aether;
    IDividends public immutable dividends;
    IERC20V2 public immutable ausd;
    IERC20V2 public immutable usdc;
    IWETH9V2 public immutable weth;
    address public immutable treasury;
    uint256 public immutable dividendBps;

    address public operator;
    bool private entered;
    mapping(address => uint256) private held;

    event Shared(address indexed token, uint256 toDividends, uint256 toTreasury);
    event Converted(address indexed token, uint256 amountIn, uint256 amountOut);
    event Paid(uint256 amount);
    event OperatorSet(address indexed operator);

    error InvalidAddress();
    error InvalidShare();
    error InvalidSwap();
    error NotOwner();
    error NotOperator();
    error NothingToPay();
    error Reentered();
    error ApprovalFailed();

    modifier nonReentrant() {
        if (entered) revert Reentered();
        entered = true;
        _;
        entered = false;
    }

    constructor(address aether_, address dividends_, address weth_, address treasury_, uint256 dividendBps_) {
        if (aether_.code.length == 0 || dividends_.code.length == 0 || weth_.code.length == 0) revert InvalidAddress();
        if (treasury_ == address(0) || treasury_ == address(this)) revert InvalidAddress();
        if (dividendBps_ == 0 || dividendBps_ > BPS) revert InvalidShare();
        aether = aether_;
        dividends = IDividends(dividends_);
        ausd = IERC20V2(IDividends(dividends_).token());
        usdc = IERC20V2(IMintedFromUsdc(address(ausd)).usdc());
        weth = IWETH9V2(weth_);
        treasury = treasury_;
        dividendBps = dividendBps_;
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
        amount = fromUsdc + _share(address(ausd));
        if (amount == 0) revert NothingToPay();
        _hold(address(usdc), 0);
        _hold(address(ausd), 0);
        if (fromUsdc > 0) IMintedFromUsdc(address(ausd)).mint(address(this), fromUsdc);
        _pay(amount);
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

        _hold(token, available - spent);
        emit Converted(token, spent, amountOut);
        _pay(amountOut);
    }

    function share(address token) external nonReentrant {
        _hold(token, _share(token));
    }

    function waiting(address token) external view returns (uint256 forDividends, uint256 forTreasury) {
        uint256 balance = IERC20V2(token).balanceOf(address(this));
        if (token == address(weth)) balance += address(this).balance;
        (forDividends, forTreasury) = _split(token, balance);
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

    function _pay(uint256 amount) private {
        emit Paid(amount);
        dividends.fund(amount);
    }

    function _approve(address token, uint256 amount) private {
        (bool ok, bytes memory data) = token.call(abi.encodeWithSelector(IERC20V2.approve.selector, aether, amount));
        if (!ok || (data.length > 0 && !abi.decode(data, (bool)))) revert ApprovalFailed();
    }
}
