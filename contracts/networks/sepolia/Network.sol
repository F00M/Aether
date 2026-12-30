pragma solidity ^0.8.24;

library Network {
    address internal constant USDC = 0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238;
    address internal constant AUSD = 0x32b7C60Bf4E933eAbb8A92DE745cfE02b98E3d5F;
    address internal constant V2_FACTORY = 0xF62c03E08ada871A0bEb309762E260a7a6a880E6;
    address internal constant V3_FACTORY = 0x0227628f3F023bb0B980b67D528571c95c6DaC1c;
    address internal constant POOL_MANAGER = 0xE03A1074c86CFeDd5C142C4F04F1a1536e203543;

    function v2Fork(address) internal pure returns (bytes32 initCodeHash, uint256 feeBps) {}
}
