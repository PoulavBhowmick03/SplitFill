// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {PoolRegistry} from "../src/PoolRegistry.sol";
import {RebateVault} from "../src/RebateVault.sol";

interface DeployVm {
    function envAddress(string calldata name) external view returns (address);
    function envOr(string calldata name, uint256 defaultValue) external view returns (uint256);
    function startBroadcast(address signer) external;
    function stopBroadcast() external;
}

contract DeploySplitFill {
    using SafeERC20 for IERC20;

    error WrongChain(uint256 chain);
    error BadConfiguration();

    DeployVm private constant VM = DeployVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address public constant BASE_SEPOLIA_USDC = 0x036CbD53842c5426634e7929541eC2318f3dCF7e;

    /// @notice Deploys the registry and vault, and authorizes the vault's operator-funded deposits.
    function run() external returns (PoolRegistry registry, RebateVault vault) {
        if (block.chainid != 84532 && block.chainid != 31337) {
            revert WrongChain(block.chainid);
        }
        address operator = VM.envAddress("SPLITFILL_OPERATOR_ADDRESS");
        address asset = block.chainid == 84532 ? BASE_SEPOLIA_USDC : VM.envAddress("SPLITFILL_USDC");
        uint256 allowance = VM.envOr("SPLITFILL_VAULT_ALLOWANCE", uint256(20_000_000));
        if (
            operator == address(0) || asset.code.length == 0 || IERC20Metadata(asset).decimals() != 6 || allowance == 0
                || allowance == type(uint256).max
        ) {
            revert BadConfiguration();
        }

        VM.startBroadcast(operator);
        registry = new PoolRegistry(operator);
        vault = new RebateVault(IERC20(asset), registry);
        IERC20(asset).forceApprove(address(vault), allowance);
        VM.stopBroadcast();
    }
}
