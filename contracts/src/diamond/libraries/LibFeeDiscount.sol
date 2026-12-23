pragma solidity ^0.8.24;

interface ILockedBalance {
    function lockedOf(address account) external view returns (uint256);
}

library LibFeeDiscount {
    bytes32 internal constant STORAGE_POSITION = keccak256("aether.aggregator.feeDiscount.v1");
    uint256 internal constant BPS = 10000;
    uint256 internal constant MAX_DISCOUNT_BPS = 5000;
    uint256 internal constant MAX_TIERS = 8;
    uint256 internal constant LOCK_READ_GAS = 50000;

    struct Tier {
        uint128 minLocked;
        uint16 discountBps;
    }

    struct Storage {
        address lock;
        Tier[] tiers;
    }

    function store() internal pure returns (Storage storage s) {
        bytes32 position = STORAGE_POSITION;
        assembly {
            s.slot := position
        }
    }

    function discountBpsOf(address account) internal view returns (uint256 discountBps) {
        Storage storage s = store();
        uint256 count = s.tiers.length;
        if (count == 0) return 0;

        (bool ok, bytes memory data) =
            s.lock.staticcall{ gas: LOCK_READ_GAS }(abi.encodeCall(ILockedBalance.lockedOf, (account)));
        if (!ok || data.length != 32) return 0;

        uint256 locked = abi.decode(data, (uint256));
        for (uint256 i; i < count; i++) {
            Tier memory tier = s.tiers[i];
            if (locked < tier.minLocked) break;
            discountBps = tier.discountBps;
        }
    }
}
