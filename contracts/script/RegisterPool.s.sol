// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {PoolRegistry} from "../src/PoolRegistry.sol";

interface RegisterVm {
    function envAddress(string calldata name) external view returns (address);
    function envBytes32(string calldata name) external view returns (bytes32);
    function envString(string calldata name) external view returns (string memory);
    function startBroadcast(address signer) external;
    function stopBroadcast() external;
}

contract RegisterSplitFillPool {
    error WrongChain(uint256 chain);
    error PoolConfigurationMismatch();
    error ClosedEpoch();

    RegisterVm private constant VM = RegisterVm(address(uint160(uint256(keccak256("hevm cheat code")))));

    /// @notice Registers a public pool and opens its first epoch. Repeating the same setup is safe.
    function run() external returns (bytes32 poolId) {
        if (block.chainid != 84532 && block.chainid != 31337) {
            revert WrongChain(block.chainid);
        }
        PoolRegistry registry = PoolRegistry(VM.envAddress("SPLITFILL_REGISTRY"));
        address operator = VM.envAddress("SPLITFILL_OPERATOR_ADDRESS");
        if (operator != registry.OPERATOR()) revert PoolConfigurationMismatch();
        poolId = VM.envBytes32("SPLITFILL_POOL_ID");
        bytes32 contentHash = VM.envBytes32("SPLITFILL_CONTENT_HASH");
        string memory uri = VM.envString("SPLITFILL_PUBLIC_DOCUMENT_URI");
        string memory model = VM.envString("SPLITFILL_MODEL");

        (bytes32 existingHash, string memory existingUri, string memory existingModel, uint256 epoch, bool active) =
            registry.pools(poolId);
        if (existingHash != bytes32(0)) {
            if (
                existingHash != contentHash || keccak256(bytes(existingUri)) != keccak256(bytes(uri))
                    || keccak256(bytes(existingModel)) != keccak256(bytes(model))
            ) revert PoolConfigurationMismatch();
            if (active) return poolId;
            if (epoch != 0) revert ClosedEpoch();
        }

        VM.startBroadcast(operator);
        if (existingHash == bytes32(0)) {
            registry.register(poolId, contentHash, uri, model);
        }
        registry.startEpoch(poolId);
        VM.stopBroadcast();
    }
}
