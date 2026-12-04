// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {PoolRegistry} from "../src/PoolRegistry.sol";

interface RentVm {
    function envAddress(string calldata name) external view returns (address);
    function envBytes32(string calldata name) external view returns (bytes32);
    function envUint(string calldata name) external view returns (uint256);
    function startBroadcast(address signer) external;
    function stopBroadcast() external;
}

contract CheckpointSplitFillRent {
    error BadConfiguration();

    RentVm private constant VM = RentVm(address(uint160(uint256(keccak256("hevm cheat code")))));

    /// @notice Publishes a reviewed gateway rent checkpoint to Anvil or Base Sepolia.
    function run() external {
        if (block.chainid != 84532 && block.chainid != 31337) revert BadConfiguration();
        PoolRegistry registry = PoolRegistry(VM.envAddress("SPLITFILL_REGISTRY"));
        address operator = VM.envAddress("SPLITFILL_OPERATOR_ADDRESS");
        bytes32 pool = VM.envBytes32("SPLITFILL_POOL_ID");
        uint256 epoch = VM.envUint("SPLITFILL_RENT_EPOCH");
        uint256 step = VM.envUint("SPLITFILL_RENT_STEP");
        uint256 remaining = VM.envUint("SPLITFILL_RENT_REMAINING");
        if (operator != registry.OPERATOR() || step == 0 || step > type(uint64).max || remaining > type(uint128).max) {
            revert BadConfiguration();
        }
        (uint64 knownStep, uint128 knownBalance) = registry.rentCheckpoints(pool, epoch);
        if (knownStep == step && knownBalance == remaining) return;
        VM.startBroadcast(operator);
        registry.checkpointRent(pool, epoch, uint64(step), uint128(remaining));
        VM.stopBroadcast();
    }
}
