// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

contract PoolRegistry {
    error Unauthorized();
    error InvalidPool();
    error InvalidEpoch();
    error ZeroOperator();
    error InvalidRentCheckpoint();

    struct Pool {
        bytes32 contentHash;
        string uri;
        string modelId;
        uint256 epoch;
        bool active;
    }

    struct RentCheckpoint {
        uint64 step;
        uint128 remaining;
    }

    address public immutable OPERATOR;
    mapping(bytes32 => Pool) public pools;
    mapping(bytes32 => mapping(uint256 => RentCheckpoint)) public rentCheckpoints;

    event PoolRegistered(bytes32 indexed poolId, bytes32 contentHash, string uri, string modelId);
    event EpochStarted(bytes32 indexed poolId, uint256 indexed epoch);
    event EpochEnded(bytes32 indexed poolId, uint256 indexed epoch);
    event RentCheckpointRecorded(bytes32 indexed poolId, uint256 indexed epoch, uint64 step, uint128 remaining);

    /// @notice Sets the operator that registers public pools and manages epochs.
    constructor(address operator) {
        if (operator == address(0)) revert ZeroOperator();
        OPERATOR = operator;
    }

    modifier onlyOperator() {
        if (msg.sender != OPERATOR) revert Unauthorized();
        _;
    }

    /// @notice Registers the immutable metadata for a public document.
    function register(bytes32 poolId, bytes32 contentHash, string calldata uri, string calldata modelId)
        external
        onlyOperator
    {
        if (
            poolId == bytes32(0) || contentHash == bytes32(0) || bytes(uri).length == 0 || bytes(modelId).length == 0
                || pools[poolId].contentHash != bytes32(0)
        ) revert InvalidPool();
        pools[poolId] = Pool(contentHash, uri, modelId, 0, false);
        emit PoolRegistered(poolId, contentHash, uri, modelId);
    }

    /// @notice Opens the next epoch for a registered pool.
    function startEpoch(bytes32 poolId) external onlyOperator {
        Pool storage pool = pools[poolId];
        if (pool.contentHash == bytes32(0)) revert InvalidPool();
        if (pool.active) revert InvalidEpoch();
        pool.active = true;
        emit EpochStarted(poolId, ++pool.epoch);
    }

    /// @notice Closes the current epoch and leaves its rebates claimable.
    function endEpoch(bytes32 poolId) external onlyOperator {
        Pool storage pool = pools[poolId];
        if (!pool.active) revert InvalidEpoch();
        pool.active = false;
        emit EpochEnded(poolId, pool.epoch);
    }

    /// @notice Records an operator-observed rent balance and closes the epoch at zero.
    function checkpointRent(bytes32 poolId, uint256 epoch, uint64 step, uint128 remaining) external onlyOperator {
        Pool storage pool = pools[poolId];
        if (!pool.active || pool.epoch != epoch) revert InvalidEpoch();
        RentCheckpoint storage prior = rentCheckpoints[poolId][epoch];
        if (step <= prior.step || (prior.step != 0 && remaining > prior.remaining)) revert InvalidRentCheckpoint();
        prior.step = step;
        prior.remaining = remaining;
        emit RentCheckpointRecorded(poolId, epoch, step, remaining);
        if (remaining == 0) {
            pool.active = false;
            emit EpochEnded(poolId, epoch);
        }
    }

    /// @notice Returns whether the epoch is currently accepting reads.
    function isActive(bytes32 poolId, uint256 epoch) external view returns (bool) {
        Pool storage pool = pools[poolId];
        return pool.active && pool.epoch == epoch;
    }
}
