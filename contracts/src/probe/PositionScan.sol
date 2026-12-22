pragma solidity ^0.8.24;

contract PositionScan {
    constructor(address manager, address owner, uint256 first, uint256 last) {
        assembly {
            let answer := mload(0x40)
            let start := add(answer, 0x20)
            let end := start
            mstore(0, shl(224, 0x6352211e))
            for { let id := last } iszero(lt(id, first)) { id := sub(id, 1) } {
                mstore(4, id)
                if staticcall(gas(), manager, 0, 0x24, answer, 0x20) {
                    if eq(mload(answer), owner) {
                        mstore(end, id)
                        end := add(end, 0x20)
                    }
                }
            }
            return(start, sub(end, start))
        }
    }
}
