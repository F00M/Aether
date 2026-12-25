pragma solidity ^0.8.24;

interface IBeacon {
    function implementation() external view returns (address);
}

contract AetherStratusProxy {
    bytes32 private constant BEACON_SLOT = bytes32(uint256(keccak256("eip1967.proxy.beacon")) - 1);

    IBeacon private immutable beacon;

    event BeaconUpgraded(address indexed beacon);

    error InvalidBeacon();

    constructor(address beacon_, bytes memory data) {
        if (beacon_.code.length == 0) revert InvalidBeacon();
        beacon = IBeacon(beacon_);
        bytes32 slot = BEACON_SLOT;
        assembly {
            sstore(slot, beacon_)
        }
        emit BeaconUpgraded(beacon_);

        address target = IBeacon(beacon_).implementation();
        if (target.code.length == 0) revert InvalidBeacon();
        assembly {
            if iszero(delegatecall(gas(), target, add(data, 32), mload(data), 0, 0)) {
                let size := returndatasize()
                returndatacopy(data, 0, size)
                revert(data, size)
            }
        }
    }

    fallback() external {
        address target = beacon.implementation();
        assembly {
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), target, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            if iszero(ok) {
                revert(0, returndatasize())
            }
            return(0, returndatasize())
        }
    }
}
