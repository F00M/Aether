pragma solidity ^0.8.24;

contract PairScan {
    constructor(address factory, address owner, uint256 first, uint256 last) {
        assembly {
            let pairAt := mload(0x40)
            let balanceOf := add(pairAt, 0x40)
            let answer := add(pairAt, 0x80)
            let start := add(pairAt, 0xa0)
            let end := start
            mstore(pairAt, shl(224, 0x1e3dd18b))
            mstore(balanceOf, shl(224, 0x70a08231))
            mstore(add(balanceOf, 4), owner)
            for { let index := first } iszero(gt(index, last)) { index := add(index, 1) } {
                mstore(add(pairAt, 4), index)
                if staticcall(gas(), factory, pairAt, 0x24, answer, 0x20) {
                    let pair := mload(answer)
                    mstore(answer, 0)
                    if staticcall(gas(), pair, balanceOf, 0x24, answer, 0x20) {
                        if mload(answer) {
                            mstore(end, pair)
                            end := add(end, 0x20)
                        }
                    }
                }
            }
            return(start, sub(end, start))
        }
    }
}
