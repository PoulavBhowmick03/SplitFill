"""Gateway identity lookup.

Two modes behind one interface. `StaticResolver` reads values the caller
supplies (dev). `EnsResolver` resolves ENSIP-26 (`agent-endpoint`,
`agent-context`), `addr`, and ENSIP-24/ENSIP-31 (`payment-preference`)
records through `web3.py` (demo). The payment check itself lives in
`Client.sign`: it only pays an option whose `payTo` equals
`PaymentPolicy.recipient`. `policy_for` binds that recipient to the resolved
identity, so a gateway that answers with a different `payTo` is refused.
"""

from __future__ import annotations

import os
import time
from dataclasses import replace
from typing import Protocol

from ens import ENS
from eth_abi import decode as abi_decode
from eth_abi import encode as abi_encode
from eth_account import Account
from eth_utils import keccak, to_checksum_address
from pydantic import BaseModel, ConfigDict
from web3 import Web3
from web3.exceptions import Web3Exception

from .client import Address, PaymentPolicy, SignedRead, _gateway_url

# Canonical ENS entry point on mainnet and testnets. It serves ENSv2 and legacy
# resolvers alike, so the SDK never reads the old registry directly.
UNIVERSAL_RESOLVER_ADDRESS = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe"
ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"

UNIVERSAL_RESOLVER_ABI = [
    {
        "inputs": [
            {"name": "name", "type": "bytes"},
            {"name": "data", "type": "bytes"},
        ],
        "name": "resolve",
        "outputs": [
            {"name": "result", "type": "bytes"},
            {"name": "resolver", "type": "address"},
        ],
        "stateMutability": "view",
        "type": "function",
    }
]


class PaymentPreference(BaseModel):
    model_config = ConfigDict(frozen=True)
    chain_id: int
    asset: Address | None = None


class GatewayRecord(BaseModel):
    model_config = ConfigDict(frozen=True)
    name: str
    endpoint: str
    pay_to: Address
    context: str | None = None
    payment_preferences: tuple[PaymentPreference, ...] = ()


class IdentityError(LookupError):
    """The name did not resolve to a usable gateway record."""


class Resolver(Protocol):
    def resolve_gateway(self, name: str) -> GatewayRecord: ...


def dns_encode(name: str) -> bytes:
    """Encode an ENS name in DNS wire format for ENSv2 setters/resolvers."""
    stripped = name.strip().rstrip(".")
    if not stripped:
        return b"\x00"
    out = bytearray()
    for label in stripped.split("."):
        encoded = label.encode("utf-8")
        if not 1 <= len(encoded) <= 63:
            raise IdentityError(f"invalid ENS label length in {name!r}")
        out.append(len(encoded))
        out.extend(encoded)
    out.append(0)
    return bytes(out)


def encode_erc7930_eip155(chain_id: int, asset: str | None = None) -> bytes:
    """Encode an ERC-7930 v1 interoperable address for an eip155 chain/asset."""
    if chain_id <= 0:
        raise ValueError("chain_id must be positive")
    chain_ref = chain_id.to_bytes((chain_id.bit_length() + 7) // 8, "big")
    if asset is None:
        addr_bytes = b""
    else:
        raw_addr = asset.removeprefix("0x")
        if len(raw_addr) != 40:
            raise ValueError("expected 20-byte EVM asset address")
        addr_bytes = bytes.fromhex(raw_addr)
    return (
        b"\x00\x01"
        + b"\x00\x00"
        + bytes([len(chain_ref)])
        + chain_ref
        + bytes([len(addr_bytes)])
        + addr_bytes
    )


def decode_payment_preferences(raw: bytes) -> tuple[PaymentPreference, ...]:
    """Decode ENSIP-31 concatenated ERC-7930 entries; ignore malformed payloads."""
    if not raw:
        return ()
    pos = 0
    total = len(raw)
    entries: list[PaymentPreference] = []
    while pos < total:
        if pos + 6 > total:
            return ()
        version = int.from_bytes(raw[pos : pos + 2], "big")
        chain_type = int.from_bytes(raw[pos + 2 : pos + 4], "big")
        chain_ref_len = raw[pos + 4]
        pos += 5
        if chain_ref_len == 0 or pos + chain_ref_len + 1 > total:
            return ()
        chain_ref = raw[pos : pos + chain_ref_len]
        if chain_ref[0] == 0:
            return ()
        pos += chain_ref_len
        addr_len = raw[pos]
        pos += 1
        if pos + addr_len > total:
            return ()
        addr_bytes = raw[pos : pos + addr_len]
        pos += addr_len
        if version != 1:
            return ()
        if chain_type != 0:
            # Skip non-eip155 namespaces cleanly when well-framed.
            continue
        if addr_len not in (0, 20):
            return ()
        chain_id = int.from_bytes(chain_ref, "big")
        asset = to_checksum_address("0x" + addr_bytes.hex()) if addr_len == 20 else None
        entries.append(PaymentPreference(chain_id=chain_id, asset=asset))
    return tuple(entries)


class StaticResolver:
    """Dev mode. Values come from the constructor or SPLITFILL_GATEWAY_* env."""

    def __init__(self, records: dict[str, GatewayRecord] | None = None) -> None:
        self._records = dict(records or {})

    @classmethod
    def from_env(cls, name: str = "gateway.local") -> "StaticResolver":
        try:
            record = GatewayRecord(
                name=name,
                endpoint=os.environ["SPLITFILL_GATEWAY_URL"],
                pay_to=os.environ["SPLITFILL_PAY_TO"],
            )
        except KeyError as error:
            raise IdentityError(f"missing environment variable {error}") from error
        return cls({name: record})

    def resolve_gateway(self, name: str) -> GatewayRecord:
        try:
            return self._records[name]
        except KeyError:
            raise IdentityError(f"no record for {name}") from None


# Profile calls and their return types.
_PROFILES = {
    "addr": ("addr(bytes32)", ["bytes32"], "address"),
    "text": ("text(bytes32,string)", ["bytes32", "string"], "string"),
    "data": ("data(bytes32,string)", ["bytes32", "string"], "bytes"),
}

# Universal Resolver custom errors, matched by selector in the RPC error.
_NO_RESOLVER = (
    keccak(text="ResolverNotFound(bytes)")[:4].hex(),
    keccak(text="ResolverNotContract(bytes,address)")[:4].hex(),
)


class _NoResolver(Exception):
    pass


class EnsResolver:
    """Resolve ENSIP-26/31 gateway records through the Universal Resolver."""

    def __init__(
        self,
        w3: Web3,
        *,
        universal_resolver: str = UNIVERSAL_RESOLVER_ADDRESS,
    ) -> None:
        self._w3 = w3
        self._ur = w3.eth.contract(
            address=to_checksum_address(universal_resolver),
            abi=UNIVERSAL_RESOLVER_ABI,
        )

    @classmethod
    def from_rpc(
        cls,
        rpc_url: str,
        *,
        universal_resolver: str = UNIVERSAL_RESOLVER_ADDRESS,
    ) -> "EnsResolver":
        return cls(
            Web3(Web3.HTTPProvider(rpc_url)),
            universal_resolver=universal_resolver,
        )

    def _read(self, name: str, kind: str, *args):
        """One profile call. Returns None if the resolver lacks the profile.

        Raises _NoResolver if the name has no resolver at all.
        """
        signature, arg_types, return_type = _PROFILES[kind]
        node = ENS.namehash(name)
        calldata = keccak(text=signature)[:4] + abi_encode(arg_types, [node, *args])
        try:
            result, _resolver = self._ur.functions.resolve(
                dns_encode(name), calldata
            ).call()
        except (Web3Exception, ValueError) as error:
            text = f"{error} {getattr(error, 'data', '')}".lower()
            if any(selector in text for selector in _NO_RESOLVER):
                raise _NoResolver from error
            return None
        try:
            return abi_decode([return_type], result)[0]
        except Exception:
            return None

    def resolve_gateway(self, name: str) -> GatewayRecord:
        if not ENS.is_valid_name(name):
            raise IdentityError(f"invalid ENS name {name!r}")
        try:
            pay_to = self._read(name, "addr")
        except _NoResolver:
            raise IdentityError(f"no resolver configured for {name}") from None
        if not pay_to or str(pay_to).lower() == ZERO_ADDRESS:
            raise IdentityError(f"no address record for {name}")
        pay_to = to_checksum_address(pay_to)

        endpoint = ""
        for key in ("agent-endpoint[http]", "agent-endpoint", "url"):
            value = self._read(name, "text", key)
            if isinstance(value, str) and value.strip():
                endpoint = value.strip()
                break
        if not endpoint:
            raise IdentityError(f"no agent-endpoint or url record for {name}")
        try:
            endpoint = str(_gateway_url(endpoint)).rstrip("/")
        except ValueError as error:
            raise IdentityError(
                f"invalid endpoint URL for {name}: {endpoint!r}"
            ) from error

        raw_ctx = self._read(name, "text", "agent-context")
        context = (
            raw_ctx.strip() if isinstance(raw_ctx, str) and raw_ctx.strip() else None
        )

        raw_pref = self._read(name, "data", "payment-preference")
        prefs: tuple[PaymentPreference, ...] = ()
        if isinstance(raw_pref, (bytes, bytearray)) and raw_pref:
            prefs = decode_payment_preferences(bytes(raw_pref))

        return GatewayRecord(
            name=name,
            endpoint=endpoint,
            pay_to=pay_to,
            context=context,
            payment_preferences=prefs,
        )


class Consent(BaseModel):
    """An account's signed ENSIP-28 consent to be listed under a name.

    The name owner publishes `record_value` as the data record
    `accounts[<account_chain_id>][<account>]`. Nothing is sent to the gateway.
    """

    model_config = ConfigDict(frozen=True)
    name: str
    account: Address
    account_chain_id: int
    expires_at: int
    signature: str

    @property
    def record_key(self) -> str:
        return f"accounts[{self.account_chain_id}][{self.account.lower()}]"

    @property
    def record_value(self) -> str:
        return (
            "0x"
            + abi_encode(
                ["uint256", "bytes"],
                [self.expires_at, bytes.fromhex(self.signature.removeprefix("0x"))],
            ).hex()
        )


CONSENT_TYPES = {
    "Consent": [
        {"name": "node", "type": "bytes32"},
        {"name": "accountChainId", "type": "uint256"},
        {"name": "account", "type": "address"},
        {"name": "expiresAt", "type": "uint256"},
    ]
}
MAX_CONSENT_SECONDS = 2 * 365 * 86_400


def sign_consent(
    name: str,
    private_key: bytes | str,
    *,
    ens_chain_id: int,
    account_chain_id: int,
    expires_at: int,
) -> Consent:
    """Sign the ENSIP-28 consent message for `name`.

    `ens_chain_id` is the chain the name's records live on (11155111 for
    Sepolia), not the chain the account pays from. The domain has no
    verifyingContract, as the spec defines.
    """
    if not ENS.is_valid_name(name):
        raise IdentityError(f"invalid ENS name {name!r}")
    now = int(time.time())
    if expires_at <= now or expires_at > now + MAX_CONSENT_SECONDS:
        raise IdentityError("expires_at must be in the future, within two years")
    normalized = name.strip().lower()
    account = to_checksum_address(Account.from_key(private_key).address)
    signed = Account.sign_typed_data(
        private_key,
        domain_data={
            "name": "ENS Name Owned Accounts",
            "version": "1",
            "chainId": ens_chain_id,
        },
        message_types=CONSENT_TYPES,
        message_data={
            "node": ENS.namehash(normalized),
            "accountChainId": account_chain_id,
            "account": account,
            "expiresAt": expires_at,
        },
    )
    return Consent(
        name=normalized,
        account=account,
        account_chain_id=account_chain_id,
        expires_at=expires_at,
        signature="0x" + signed.signature.hex(),
    )


def attach_name(read: SignedRead, name: str) -> SignedRead:
    """Claim `name` on a signed read. The gateway checks the claim against ENS."""
    if not ENS.is_valid_name(name):
        raise IdentityError(f"invalid ENS name {name!r}")
    return replace(read, name=name.strip().lower())


def policy_for(
    record: GatewayRecord, *, chain_id: int, asset: str, max_amount: int
) -> PaymentPolicy:
    """Build a policy whose recipient is the resolved address, never the 402's."""
    return PaymentPolicy(
        chain_id=chain_id, asset=asset, recipient=record.pay_to, max_amount=max_amount
    )
