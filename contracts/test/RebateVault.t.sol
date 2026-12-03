// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {LocalUSDC} from "../script/LocalUSDC.sol";
import {PoolRegistry} from "../src/PoolRegistry.sol";
import {RebateVault} from "../src/RebateVault.sol";

interface Vm {
    struct Entry {
        string errorMessage;
        string path;
        uint64 depth;
        bool isDir;
        bool isSymlink;
    }

    function readDir(string calldata path) external view returns (Entry[] memory);
    function readFile(string calldata path) external view returns (string memory);
    function parseJsonUint(string calldata json, string calldata key) external pure returns (uint256);
    function parseJsonUintArray(string calldata json, string calldata key) external pure returns (uint256[] memory);
    function toString(uint256 value) external pure returns (string memory);
    function prank(address caller) external;
    function expectRevert(bytes4 selector) external;
    function warp(uint256 timestamp) external;
    function addr(uint256 key) external pure returns (address);
    function sign(uint256 key, bytes32 digest) external pure returns (uint8, bytes32, bytes32);
}

contract RebateVaultTest {
    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    bytes32 private constant POOL = keccak256("test pool");
    LocalUSDC private token;
    PoolRegistry private registry;
    RebateVault private vault;

    function setUp() public {
        token = new LocalUSDC();
        registry = new PoolRegistry(address(this));
        vault = new RebateVault(token, registry);
        token.mint(address(this), type(uint192).max);
        token.approve(address(vault), type(uint256).max);
    }

    function _open(bytes32 poolId) private {
        registry.register(poolId, bytes32(uint256(1)), "urn:test:public", "mock");
        registry.startEpoch(poolId);
    }

    function _reader(uint256 index) private pure returns (address) {
        return address(uint160(uint256(keccak256(abi.encode(index)))));
    }

    function testSharedPricingFixtures() public {
        Vm.Entry[] memory entries = VM.readDir("../fixtures/pricing");
        require(entries.length == 20, "expected fixture count");
        for (uint256 fixture = 0; fixture < entries.length; ++fixture) {
            string memory json = VM.readFile(entries[fixture].path);
            uint128 cost = uint128(VM.parseJsonUint(json, ".C"));
            uint256[] memory payments = VM.parseJsonUintArray(json, ".expected_payments");
            uint256[] memory dust = VM.parseJsonUintArray(json, ".expected_dust");
            bytes32 poolId = keccak256(abi.encode(fixture));
            _open(poolId);
            for (uint256 n = 1; n <= payments.length; ++n) {
                uint256 previous = token.balanceOf(address(vault));
                vault.recordRead(poolId, 1, _reader(n), cost);
                require(token.balanceOf(address(vault)) - previous == (n == 1 ? 0 : payments[n - 1]), "payment");
                uint256[] memory rebates =
                    VM.parseJsonUintArray(json, string.concat(".expected_claimables[", VM.toString(n - 1), "]"));
                uint256 liabilities;
                for (uint256 i = 1; i <= n; ++i) {
                    uint256 amount = vault.claimable(poolId, 1, _reader(i));
                    require(amount == rebates[i - 1], "entitlement");
                    liabilities += amount;
                }
                (,,, uint256 inflow,,) = vault.epochs(poolId, 1);
                require(inflow - liabilities == dust[n - 1], "fixture dust");
            }
            registry.endEpoch(poolId);
            vault.accountDust(poolId, 1, 1);
            vault.accountDust(poolId, 1, 1000);
            require(vault.sweepDust(poolId, 1) == dust[dust.length - 1], "sweep");
            for (uint256 i = 1; i <= payments.length; ++i) {
                VM.prank(_reader(i));
                vault.claim(poolId, 1);
            }
            require(token.balanceOf(address(vault)) == 0, "all liabilities paid");
        }
    }

    function testClaimAcrossJoinsAndEpochs() public {
        _open(POOL);
        vault.recordRead(POOL, 1, _reader(1), 100_000);
        vault.recordRead(POOL, 1, _reader(2), 100_000);
        VM.prank(_reader(1));
        require(vault.claim(POOL, 1) == 50_000, "initial claim");
        vault.recordRead(POOL, 1, _reader(3), 100_000);
        registry.endEpoch(POOL);
        registry.startEpoch(POOL);
        vault.recordRead(POOL, 2, _reader(1), 40_000);
        vault.recordRead(POOL, 2, _reader(2), 40_000);
        require(vault.claimable(POOL, 1, _reader(1)) == 16_666, "epoch 1");
        require(vault.claimable(POOL, 2, _reader(1)) == 20_000, "epoch 2");
        vault.accountDust(POOL, 1, 3);
        require(vault.sweepDust(POOL, 1) == 2, "dust before withdrawals");
        VM.expectRevert(RebateVault.DustUnavailable.selector);
        vault.sweepDust(POOL, 1);
        VM.prank(_reader(1));
        require(vault.claim(POOL, 1) == 16_666, "remaining claim");
        VM.prank(_reader(2));
        require(vault.claim(POOL, 1) == 16_666, "second claim");
        require(token.balanceOf(address(vault)) == 20_000, "untouched epoch backing");
    }

    function testRejectsUnauthorizedAndDuplicateReads() public {
        _open(POOL);
        VM.prank(_reader(1));
        VM.expectRevert(RebateVault.Unauthorized.selector);
        vault.recordRead(POOL, 1, _reader(1), 100);
        vault.recordRead(POOL, 1, _reader(1), 100);
        VM.expectRevert(RebateVault.InvalidRead.selector);
        vault.recordRead(POOL, 1, _reader(1), 100);
        VM.expectRevert(RebateVault.InvalidRead.selector);
        vault.recordRead(POOL, 1, _reader(2), 101);
        VM.expectRevert(RebateVault.InvalidEpoch.selector);
        vault.recordRead(POOL, 2, _reader(2), 100);
    }

    function _authorization(uint256 key, uint256 amount, bytes32 nonce)
        private
        view
        returns (RebateVault.Authorization memory)
    {
        uint256 expiry = block.timestamp + 60;
        bytes32 digest = token.authorizationDigest(VM.addr(key), address(this), amount, 1, expiry, nonce);
        (uint8 v, bytes32 r, bytes32 s) = VM.sign(key, digest);
        return RebateVault.Authorization(1, expiry, nonce, v, r, s);
    }

    function testStaleAuthorizedReadRollsBackTransferAndNonce() public {
        _open(POOL);
        VM.warp(100);
        vault.recordRead(POOL, 1, _reader(1), 100);
        uint256 readerKey = 123;
        address reader = VM.addr(readerKey);
        token.mint(reader, 100);

        bytes32 staleNonce = keccak256("stale quote");
        RebateVault.Authorization memory stale = _authorization(readerKey, 100, staleNonce);
        VM.expectRevert(RebateVault.InvalidRead.selector);
        vault.recordAuthorizedRead(POOL, 1, reader, 100, 1, stale);
        require(token.balanceOf(reader) == 100, "stale read did not transfer funds");
        require(!token.authorizationState(reader, staleNonce), "stale read did not consume nonce");

        bytes32 freshNonce = keccak256("fresh quote");
        RebateVault.Authorization memory fresh = _authorization(readerKey, 50, freshNonce);
        vault.recordAuthorizedRead(POOL, 1, reader, 100, 2, fresh);
        require(token.balanceOf(reader) == 50, "authorized payment");
        require(token.balanceOf(address(vault)) == 50, "atomic vault backing");
        require(token.authorizationState(reader, freshNonce), "authorized nonce consumed");
    }

    function testRecordsVerifiedFacilitatorTransferAndRejectsDuplicateReferences() public {
        _open(POOL);
        VM.warp(100);
        vault.recordRead(POOL, 1, _reader(1), 100);
        address reader = VM.addr(123);
        token.mint(reader, 100);
        bytes32 nonce = keccak256("facilitated payment");
        bytes32 transfer = keccak256("public facilitator tx");

        VM.expectRevert(RebateVault.InvalidFacilitatedPayment.selector);
        vault.recordFacilitatedRead(POOL, 1, reader, 100, 2, nonce, transfer);

        RebateVault.Authorization memory auth = _authorization(123, 50, nonce);
        VM.prank(address(0xface));
        token.transferWithAuthorization(
            reader, address(this), 50, auth.validAfter, auth.validBefore, nonce, auth.v, auth.r, auth.s
        );
        VM.prank(reader);
        VM.expectRevert(RebateVault.Unauthorized.selector);
        vault.recordFacilitatedRead(POOL, 1, reader, 100, 2, nonce, transfer);
        vault.recordFacilitatedRead(POOL, 1, reader, 100, 2, nonce, transfer);
        require(token.balanceOf(reader) == 50, "facilitator debited only once");
        require(token.balanceOf(address(vault)) == 50, "funded vault");
        require(vault.recordedPaymentTransactions(transfer), "payment reference recorded");

        VM.expectRevert(RebateVault.InvalidFacilitatedPayment.selector);
        vault.recordFacilitatedRead(POOL, 1, reader, 100, 3, nonce, transfer);
        VM.expectRevert(RebateVault.InvalidFacilitatedPayment.selector);
        vault.recordFacilitatedRead(POOL, 1, reader, 100, 3, nonce, keccak256("different tx"));
    }

    function testRentCheckpointClosesEpochWithoutChangingClaims() public {
        _open(POOL);
        vault.recordRead(POOL, 1, _reader(1), 100);
        vault.recordRead(POOL, 1, _reader(2), 100);

        VM.prank(_reader(1));
        VM.expectRevert(PoolRegistry.Unauthorized.selector);
        registry.checkpointRent(POOL, 1, 1, 200);
        registry.checkpointRent(POOL, 1, 2, 100);
        VM.expectRevert(PoolRegistry.InvalidRentCheckpoint.selector);
        registry.checkpointRent(POOL, 1, 1, 100);
        VM.expectRevert(PoolRegistry.InvalidRentCheckpoint.selector);
        registry.checkpointRent(POOL, 1, 3, 101);

        registry.checkpointRent(POOL, 1, 3, 0);
        require(!registry.isActive(POOL, 1), "epoch closed");
        VM.expectRevert(RebateVault.InvalidEpoch.selector);
        vault.recordRead(POOL, 1, _reader(3), 100);
        VM.prank(_reader(1));
        require(vault.claim(POOL, 1) == 50, "prior rebate remains claimable");
        registry.startEpoch(POOL);
        require(registry.isActive(POOL, 2), "next epoch can open");
        (uint64 step, uint128 remaining) = registry.rentCheckpoints(POOL, 2);
        require(step == 0 && remaining == 0, "checkpoint scoped to its era");
    }

    function testFuzzEpochIsSolvent(uint128 cost, uint8 count) public {
        _open(POOL);
        uint256 n = uint256(count) % 12 + 1;
        uint256 deposits;
        for (uint256 i = 1; i <= n; ++i) {
            vault.recordRead(POOL, 1, _reader(i), cost);
            if (i > 1) deposits += (uint256(cost) + i - 1) / i;
        }
        uint256 total;
        for (uint256 i = 1; i <= n; ++i) {
            uint256 paid = (uint256(cost) + i - 1) / i;
            VM.prank(_reader(i));
            uint256 claimed = vault.claim(POOL, 1);
            require(claimed <= paid && paid - claimed <= cost, "reader budget");
            total += claimed;
        }
        uint256 bound = n == 1 ? 0 : 2 * n - 3;
        require(deposits >= total && deposits - total <= bound, "dust bound");
        require(token.balanceOf(address(vault)) == deposits - total, "vault balance");
    }
}
