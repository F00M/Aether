pragma solidity ^0.8.24;

import { LibDiamond } from "../libraries/LibDiamond.sol";
import { LibFeeDiscount } from "../libraries/LibFeeDiscount.sol";

contract FeeDiscountFacet {
    event FeeDiscountSet(address indexed lock, LibFeeDiscount.Tier[] tiers);

    error InvalidLock();
    error InvalidTiers();

    function setFeeDiscount(address lock, LibFeeDiscount.Tier[] calldata tiers) external {
        LibDiamond.enforceIsContractOwner();
        if (tiers.length > LibFeeDiscount.MAX_TIERS) revert InvalidTiers();
        if (tiers.length > 0 && lock.code.length == 0) revert InvalidLock();

        LibFeeDiscount.Storage storage s = LibFeeDiscount.store();
        s.lock = lock;
        delete s.tiers;
        uint256 minLocked;
        uint256 discountBps;
        for (uint256 i; i < tiers.length; i++) {
            if (tiers[i].minLocked <= minLocked || tiers[i].discountBps <= discountBps) revert InvalidTiers();
            minLocked = tiers[i].minLocked;
            discountBps = tiers[i].discountBps;
            s.tiers.push(tiers[i]);
        }
        if (discountBps > LibFeeDiscount.MAX_DISCOUNT_BPS) revert InvalidTiers();
        emit FeeDiscountSet(lock, tiers);
    }

    function feeDiscount() external view returns (address lock, LibFeeDiscount.Tier[] memory tiers) {
        LibFeeDiscount.Storage storage s = LibFeeDiscount.store();
        return (s.lock, s.tiers);
    }

    function feeDiscountBpsOf(address account) external view returns (uint256) {
        return LibFeeDiscount.discountBpsOf(account);
    }
}
