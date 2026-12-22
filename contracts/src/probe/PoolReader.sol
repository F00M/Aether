pragma solidity ^0.8.24;

contract PoolReader {
    fallback() external {
        assembly {
            function ask(target, selector, argument, size) {
                mstore(0, shl(224, selector))
                mstore(4, argument)
                let ok := staticcall(gas(), target, 0, 0x24, 0, 0x40)
                if or(iszero(ok), lt(returndatasize(), size)) {
                    mstore(0, 0)
                    mstore(0x20, 0)
                }
            }
            function mapped(key, base) -> slot {
                mstore(0, key)
                mstore(0x20, base)
                slot := keccak256(0, 0x40)
            }
            function load(manager, start, count) {
                mstore(start, shl(224, 0xdbd035ff))
                mstore(add(start, 4), 0x20)
                mstore(add(start, 0x24), count)
                if iszero(staticcall(gas(), manager, start, add(0x44, mul(count, 0x20)), 0, 0)) { revert(0, 0) }
                returndatacopy(start, 0x40, mul(count, 0x20))
            }

            let manager := calldataload(0)
            let out := 0x80
            for { let at := 0x20 } lt(at, calldatasize()) { at := add(at, 36) } {
                let head := calldataload(at)
                let kind := byte(0, head)
                let reach := byte(1, head)
                let spacing := and(shr(224, head), 0xffff)
                let id := calldataload(add(at, 4))

                if eq(kind, 2) {
                    ask(id, 0x0902f1ac, 0, 0x40)
                    mstore(out, mload(0))
                    mstore(add(out, 0x20), mload(0x20))
                    out := add(out, 0x40)
                    continue
                }

                let tick
                let alive
                let base
                switch kind
                case 4 {
                    base := mapped(id, 6)
                    mstore(add(out, 0x44), base)
                    mstore(add(out, 0x64), add(base, 3))
                    load(manager, out, 2)
                    let slot0 := mload(out)
                    tick := signextend(2, shr(160, slot0))
                    alive := and(gt(shl(96, slot0), 0), gt(shl(128, mload(add(out, 0x20))), 0))
                    out := add(out, 0x40)
                }
                default {
                    ask(id, 0x3850c7bd, 0, 0x40)
                    let price := mload(0)
                    tick := mload(0x20)
                    mstore(out, price)
                    mstore(add(out, 0x20), tick)
                    ask(id, 0x1a686502, 0, 0x20)
                    let liquidity := mload(0)
                    mstore(add(out, 0x40), liquidity)
                    alive := and(gt(price, 0), gt(liquidity, 0))
                    out := add(out, 0x60)
                }
                if or(iszero(alive), eq(reach, 0xff)) { continue }

                let centre := sdiv(tick, spacing)
                if slt(smod(tick, spacing), 0) { centre := sub(centre, 1) }
                let first := sub(sar(8, centre), reach)
                let count := add(mul(reach, 2), 1)
                let words := out
                switch kind
                case 4 {
                    for { let i := 0 } lt(i, count) { i := add(i, 1) } {
                        mstore(add(add(out, 0x44), mul(i, 0x20)), mapped(add(first, i), add(base, 5)))
                    }
                    load(manager, out, count)
                }
                default {
                    for { let i := 0 } lt(i, count) { i := add(i, 1) } {
                        ask(id, 0x5339c296, add(first, i), 0x20)
                        mstore(add(out, mul(i, 0x20)), mload(0))
                    }
                }
                out := add(out, mul(count, 0x20))

                let found := 0
                for { let i := 0 } lt(i, count) { i := add(i, 1) } {
                    let bits := mload(add(words, mul(i, 0x20)))
                    let index := mul(add(first, i), 256)
                    for {} bits {} {
                        if iszero(and(bits, 0xffff)) {
                            bits := shr(16, bits)
                            index := add(index, 16)
                            continue
                        }
                        if and(bits, 1) {
                            let key := mul(index, spacing)
                            switch kind
                            case 4 { mstore(add(add(out, 0x44), mul(found, 0x20)), mapped(key, add(base, 4))) }
                            default {
                                ask(id, 0xf30dba93, key, 0x40)
                                mstore(add(out, mul(found, 0x20)), mload(0x20))
                            }
                            found := add(found, 1)
                        }
                        bits := shr(1, bits)
                        index := add(index, 1)
                    }
                }
                if found {
                    if eq(kind, 4) { load(manager, out, found) }
                    out := add(out, mul(found, 0x20))
                }
            }
            return(0x80, sub(out, 0x80))
        }
    }
}
