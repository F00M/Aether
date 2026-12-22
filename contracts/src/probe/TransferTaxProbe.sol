pragma solidity ^0.8.24;

interface IERC20Balance {
    function balanceOf(address account) external view returns (uint256);
}

contract TransferTaxProbe {
    function probe(address token, address to) external returns (uint256 sent, uint256 received) {
        uint256 held = IERC20Balance(token).balanceOf(address(this));
        sent = held / 10000;
        if (sent < 10000) sent = held / 2 < 10000 ? held / 2 : 10000;
        uint256 before = IERC20Balance(token).balanceOf(to);
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0xa9059cbb, to, sent));
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))));
        received = IERC20Balance(token).balanceOf(to) - before;
    }
}
