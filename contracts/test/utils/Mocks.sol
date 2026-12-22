pragma solidity ^0.8.24;

interface IMintable {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

contract MockToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) internal allowances;
    uint256 public taxBps;

    constructor(uint256 taxBps_) {
        taxBps = taxBps_;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function allowance(address owner, address spender) public view virtual returns (uint256) {
        return allowances[owner][spender];
    }

    function approve(address spender, uint256 amount) external virtual returns (bool) {
        allowances[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external virtual returns (bool) {
        _move(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external virtual returns (bool) {
        uint256 allowed = allowance(from, msg.sender);
        require(allowed >= amount, "allowance");
        if (allowed != type(uint256).max) allowances[from][msg.sender] = allowed - amount;
        _move(from, to, amount);
        return true;
    }

    function _move(address from, address to, uint256 amount) internal {
        require(balanceOf[from] >= amount, "balance");
        balanceOf[from] -= amount;
        balanceOf[to] += amount - amount * taxBps / 10000;
    }
}

contract ReentrantToken is MockToken(0) {
    address private target;
    bytes private payload;
    bytes public answer;
    bool public succeeded;
    bool public tried;
    bool private onTransfer;

    function arm(address target_, bytes calldata payload_) external {
        target = target_;
        payload = payload_;
    }

    function armTransfer(address target_, bytes calldata payload_) external {
        target = target_;
        payload = payload_;
        onTransfer = true;
    }

    function transfer(address to, uint256 amount) external override returns (bool) {
        _move(msg.sender, to, amount);
        if (onTransfer) _enter();
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external override returns (bool) {
        _move(from, to, amount);
        if (!onTransfer) _enter();
        return true;
    }

    function _enter() private {
        if (tried) return;
        tried = true;
        (succeeded, answer) = target.call(payload);
    }
}

contract FixedPermit2Token is MockToken(0) {
    address private immutable permit2;

    constructor(address permit2_) {
        permit2 = permit2_;
    }

    function allowance(address owner, address spender) public view override returns (uint256) {
        return spender == permit2 ? type(uint256).max : allowances[owner][spender];
    }

    function approve(address spender, uint256 amount) external override returns (bool) {
        require(spender != permit2, "fixed");
        allowances[msg.sender][spender] = amount;
        return true;
    }
}

contract MockWeth is MockToken(0) {
    function deposit() external payable {
        balanceOf[msg.sender] += msg.value;
    }

    function withdraw(uint256 amount) external {
        require(balanceOf[msg.sender] >= amount, "balance");
        balanceOf[msg.sender] -= amount;
        (bool ok, ) = msg.sender.call{ value: amount }("");
        require(ok, "native");
    }
}

contract MockPermit2 {
    struct Allowance {
        uint160 amount;
        uint48 expiration;
    }

    mapping(address => mapping(address => mapping(address => Allowance))) public allowance;

    function approve(address token, address spender, uint160 amount, uint48 expiration) external {
        allowance[msg.sender][token][spender] =
            Allowance(amount, expiration == 0 ? uint48(block.timestamp) : expiration);
    }

    function transferFrom(address from, address to, uint160 amount, address token) external {
        Allowance storage allowed = allowance[from][token][msg.sender];
        require(block.timestamp <= allowed.expiration, "expired");
        require(allowed.amount >= amount, "permit2 allowance");
        if (allowed.amount != type(uint160).max) allowed.amount -= amount;
        IMintable(token).transferFrom(from, to, amount);
    }
}

contract MockRouter {
    MockPermit2 private immutable permit2;

    constructor(MockPermit2 permit2_) {
        permit2 = permit2_;
    }

    receive() external payable {}

    function pullPermit2(address token, uint256 amount, address to) public {
        permit2.transferFrom(msg.sender, to, uint160(amount), token);
    }

    function pullDirect(address token, uint256 amount, address to) public {
        IMintable(token).transferFrom(msg.sender, to, amount);
    }

    function pay(address token, uint256 amount, address to) public payable {
        if (token == address(0)) {
            (bool ok, ) = to.call{ value: amount }("");
            require(ok, "native");
        } else {
            IMintable(token).transfer(to, amount);
        }
    }

    function swapPermit2(address tokenIn, uint256 amountIn, address tokenOut, uint256 amountOut) external payable {
        pullPermit2(tokenIn, amountIn, address(this));
        pay(tokenOut, amountOut, msg.sender);
    }

    function swapDirect(address tokenIn, uint256 amountIn, address tokenOut, uint256 amountOut) external payable {
        pullDirect(tokenIn, amountIn, address(this));
        pay(tokenOut, amountOut, msg.sender);
    }

    function swapNative(address tokenOut, uint256 amountOut, uint256 nativeBack) external payable {
        pay(tokenOut, amountOut, msg.sender);
        pay(address(0), nativeBack, msg.sender);
    }
}

interface ISwapCallback {
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external;
}

contract MockV3Pool {
    address private token0;
    address private token1;
    uint256 private maxIn;
    uint256 private overcharge;

    function setUp(address token0_, address token1_) external {
        token0 = token0_;
        token1 = token1_;
        maxIn = type(uint256).max;
    }

    function setMaxIn(uint256 maxIn_) external {
        maxIn = maxIn_;
    }

    function setOvercharge(uint256 overcharge_) external {
        overcharge = overcharge_;
    }

    function swap(
        address recipient,
        bool zeroForOne,
        int256 amountSpecified,
        uint160,
        bytes calldata data
    ) external returns (int256 amount0, int256 amount1) {
        uint256 amount = uint256(amountSpecified);
        if (amount > maxIn) amount = maxIn;
        IMintable(zeroForOne ? token1 : token0).transfer(recipient, amount);
        int256 paid = int256(amount + overcharge);
        (amount0, amount1) = zeroForOne ? (paid, -int256(amount)) : (-int256(amount), paid);
        ISwapCallback(msg.sender).uniswapV3SwapCallback(amount0, amount1, data);
    }
}

interface IUnlockCallback {
    function unlockCallback(bytes calldata data) external returns (bytes memory);
}

contract MockPoolManager {
    struct PoolKey {
        address currency0;
        address currency1;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
    }

    struct SwapParams {
        bool zeroForOne;
        int256 amountSpecified;
        uint160 sqrtPriceLimitX96;
    }

    mapping(address => int256) private deltas;
    mapping(bytes32 => uint256) private maxIn;
    mapping(bytes32 => bool) private limited;
    uint256 private overcharge;
    uint256 private open;
    uint256 public unlocks;
    bool private unlocked;
    address private synced;
    uint256 private reserves;

    receive() external payable {}

    function setMaxIn(address tokenA, address tokenB, uint256 amount) external {
        maxIn[_pair(tokenA, tokenB)] = amount;
        limited[_pair(tokenA, tokenB)] = true;
    }

    function setOvercharge(uint256 amount) external {
        overcharge = amount;
    }

    function unlock(bytes calldata data) external returns (bytes memory result) {
        require(!unlocked, "already unlocked");
        unlocked = true;
        unlocks++;
        result = IUnlockCallback(msg.sender).unlockCallback(data);
        require(open == 0, "not settled");
        unlocked = false;
    }

    function swap(PoolKey memory key, SwapParams memory params, bytes calldata) external returns (int256) {
        require(unlocked && key.currency0 < key.currency1, "pool");
        require(params.amountSpecified < 0, "exact in");
        uint256 amount = uint256(-params.amountSpecified);
        bytes32 pair = _pair(key.currency0, key.currency1);
        if (limited[pair] && amount > maxIn[pair]) amount = maxIn[pair];
        int256 paid = -int256(amount + overcharge);
        (int256 amount0, int256 amount1) = params.zeroForOne ? (paid, int256(amount)) : (int256(amount), paid);
        _account(key.currency0, amount0);
        _account(key.currency1, amount1);
        return amount0 << 128 | int256(uint256(uint128(int128(amount1))));
    }

    function sync(address currency) external {
        synced = currency;
        reserves = currency == address(0) ? 0 : IMintable(currency).balanceOf(address(this));
    }

    function settle() external payable returns (uint256 paid) {
        require(unlocked, "locked");
        if (synced == address(0)) {
            paid = msg.value;
        } else {
            require(msg.value == 0, "native");
            paid = IMintable(synced).balanceOf(address(this)) - reserves;
        }
        _account(synced, int256(paid));
        synced = address(0);
    }

    function take(address currency, address to, uint256 amount) external {
        require(unlocked, "locked");
        _account(currency, -int256(amount));
        if (currency == address(0)) {
            (bool ok, ) = to.call{ value: amount }("");
            require(ok, "native");
        } else {
            IMintable(currency).transfer(to, amount);
        }
    }

    function _account(address currency, int256 change) private {
        int256 before = deltas[currency];
        int256 current = before + change;
        if (before == 0 && current != 0) open++;
        if (before != 0 && current == 0) open--;
        deltas[currency] = current;
    }

    function _pair(address tokenA, address tokenB) private pure returns (bytes32) {
        return tokenA < tokenB ? keccak256(abi.encode(tokenA, tokenB)) : keccak256(abi.encode(tokenB, tokenA));
    }
}
