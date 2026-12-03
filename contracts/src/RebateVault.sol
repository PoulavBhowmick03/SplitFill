// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {PoolRegistry} from "./PoolRegistry.sol";

interface IAuthorizedToken {
    function authorizationState(address authorizer, bytes32 nonce) external view returns (bool);

    function transferWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}

contract RebateVault is ReentrancyGuard {
    using SafeERC20 for IERC20;

    error Unauthorized();
    error InvalidEpoch();
    error InvalidRead();
    error InvalidBatch();
    error DustUnavailable();
    error IncorrectDeposit();
    error InvalidFacilitatedPayment();

    struct Read {
        uint64 index;
        uint128 claimed;
    }

    struct Epoch {
        uint128 cost;
        uint64 readers;
        uint64 accountedReaders;
        uint256 inflow;
        uint256 liabilities;
        bool swept;
    }

    struct Authorization {
        uint256 validAfter;
        uint256 validBefore;
        bytes32 nonce;
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    IERC20 public immutable token;
    PoolRegistry public immutable registry;
    address public immutable OPERATOR;
    mapping(bytes32 => mapping(uint256 => Epoch)) public epochs;
    mapping(bytes32 => mapping(uint256 => mapping(address => Read))) public reads;

    mapping(bytes32 => bool) public recordedPaymentTransactions;
    mapping(address => mapping(bytes32 => bool)) public recordedAuthorizations;

    event FacilitatedPaymentRecorded(bytes32 indexed paymentTransaction, address indexed reader, bytes32 indexed nonce);
    event ReadRecorded(
        bytes32 indexed poolId, uint256 indexed epoch, address indexed reader, uint64 index, uint128 paid
    );
    event AuthorizationRecorded(
        bytes32 indexed nonce, address indexed reader, bytes32 indexed poolId, uint256 epoch, uint64 index, uint128 paid
    );
    event Claimed(bytes32 indexed poolId, uint256 indexed epoch, address indexed reader, uint128 amount);
    event DustSwept(bytes32 indexed poolId, uint256 indexed epoch, uint256 amount);

    /// @notice Binds the vault to one token and one registry operator.
    constructor(IERC20 asset, PoolRegistry poolRegistry) {
        token = asset;
        registry = poolRegistry;
        OPERATOR = poolRegistry.OPERATOR();
    }

    modifier onlyOperator() {
        if (msg.sender != OPERATOR) revert Unauthorized();
        _;
    }

    /// @notice Records a read. The operator funds the vault after the founder's read.
    function recordRead(bytes32 poolId, uint256 epoch, address reader, uint128 cost)
        external
        onlyOperator
        nonReentrant
    {
        _record(poolId, epoch, reader, cost, epochs[poolId][epoch].readers + 1);
    }

    /// @notice Settles a reader's exact token authorization and records the read atomically.
    function recordAuthorizedRead(
        bytes32 poolId,
        uint256 epoch,
        address reader,
        uint128 cost,
        uint64 index,
        Authorization calldata auth
    ) external onlyOperator nonReentrant {
        if (index == 0) revert InvalidRead();
        uint128 amount = uint128(Math.ceilDiv(cost, index));
        _reserveAuthorization(reader, auth.nonce);
        IAuthorizedToken(address(token))
            .transferWithAuthorization(
                reader, OPERATOR, amount, auth.validAfter, auth.validBefore, auth.nonce, auth.v, auth.r, auth.s
            );
        _record(poolId, epoch, reader, cost, index);
        emit AuthorizationRecorded(auth.nonce, reader, poolId, epoch, index, amount);
    }

    /// @notice Records a facilitator transfer which the operator has verified against a chain receipt.
    /// @dev A used authorization alone does not prove a transfer. The operator must also check the
    ///      successful token receipt for its exact sender, recipient, amount and nonce.
    function recordFacilitatedRead(
        bytes32 poolId,
        uint256 epoch,
        address reader,
        uint128 cost,
        uint64 index,
        bytes32 nonce,
        bytes32 paymentTransaction
    ) external onlyOperator nonReentrant {
        if (
            index == 0 || paymentTransaction == bytes32(0) || recordedPaymentTransactions[paymentTransaction]
                || !IAuthorizedToken(address(token)).authorizationState(reader, nonce)
        ) revert InvalidFacilitatedPayment();
        _reserveAuthorization(reader, nonce);
        recordedPaymentTransactions[paymentTransaction] = true;
        _record(poolId, epoch, reader, cost, index);
        emit FacilitatedPaymentRecorded(paymentTransaction, reader, nonce);
        emit AuthorizationRecorded(nonce, reader, poolId, epoch, index, uint128(Math.ceilDiv(cost, index)));
    }

    function _reserveAuthorization(address reader, bytes32 nonce) private {
        if (recordedAuthorizations[reader][nonce]) revert InvalidFacilitatedPayment();
        recordedAuthorizations[reader][nonce] = true;
    }

    function _record(bytes32 poolId, uint256 epoch, address reader, uint128 cost, uint64 index) private {
        if (!registry.isActive(poolId, epoch)) revert InvalidEpoch();
        Epoch storage state = epochs[poolId][epoch];
        Read storage read = reads[poolId][epoch][reader];
        bool nextReader = index == state.readers + 1 && reader != address(0) && read.index == 0;
        if (!nextReader || (index != 1 && state.cost != cost)) revert InvalidRead();

        uint128 amount = uint128(Math.ceilDiv(cost, index));
        state.readers = index;
        state.cost = cost;
        read.index = index;
        if (index != 1 && amount != 0) {
            state.inflow += amount;
            uint256 beforeBalance = token.balanceOf(address(this));
            token.safeTransferFrom(OPERATOR, address(this), amount);
            if (token.balanceOf(address(this)) - beforeBalance != amount) revert IncorrectDeposit();
        }
        emit ReadRecorded(poolId, epoch, reader, index, amount);
    }

    /// @notice Returns the rebate the specified reader may withdraw.
    function claimable(bytes32 poolId, uint256 epoch, address reader) public view returns (uint128) {
        Epoch storage state = epochs[poolId][epoch];
        Read storage read = reads[poolId][epoch][reader];
        if (read.index == 0) return 0;
        return _entitlement(state.cost, read.index, state.readers) - read.claimed;
    }

    /// @notice Withdraws the caller's accrued rebate for this epoch.
    function claim(bytes32 poolId, uint256 epoch) external nonReentrant returns (uint128 amount) {
        amount = claimable(poolId, epoch, msg.sender);
        if (amount == 0) return 0;
        reads[poolId][epoch][msg.sender].claimed += amount;
        token.safeTransfer(msg.sender, amount);
        emit Claimed(poolId, epoch, msg.sender, amount);
    }

    /// @notice Accounts for a batch of final cumulative entitlements after the epoch closes.
    function accountDust(bytes32 poolId, uint256 epoch, uint64 limit) external {
        if (limit == 0 || limit > 1000) revert InvalidBatch();
        Epoch storage state = epochs[poolId][epoch];
        if (state.readers == 0 || registry.isActive(poolId, epoch)) revert InvalidEpoch();
        uint64 processed = state.accountedReaders;
        uint64 end = processed + uint64(Math.min(limit, state.readers - processed));
        uint256 liabilities = state.liabilities;
        while (processed < end) {
            liabilities += _entitlement(state.cost, ++processed, state.readers);
        }
        state.accountedReaders = end;
        state.liabilities = liabilities;
    }

    /// @notice Withdraws only rounding dust after the final entitlement scan.
    function sweepDust(bytes32 poolId, uint256 epoch) external onlyOperator nonReentrant returns (uint256 amount) {
        Epoch storage state = epochs[poolId][epoch];
        if (state.readers == 0 || state.accountedReaders != state.readers || state.swept) revert DustUnavailable();
        state.swept = true;
        amount = state.inflow - state.liabilities;
        if (amount != 0) token.safeTransfer(OPERATOR, amount);
        emit DustSwept(poolId, epoch, amount);
    }

    function _entitlement(uint128 cost, uint64 index, uint64 readers) private pure returns (uint128) {
        return uint128(Math.mulDiv(cost, readers - index, uint256(index) * readers));
    }
}
