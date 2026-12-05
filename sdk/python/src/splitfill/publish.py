"""The publisher attestation for POST /v1/pools. The bridge verifies the same typed data."""

from eth_hash.auto import keccak

from .canonical import TEMPLATE_VERSION

# What a publisher signs before the operator spends gas on its document. Nothing
# checks that the statement is true: it records who said so.
PUBLISH_STATEMENT = "I confirm this document is public and I may publish it"
PUBLISH_DOMAIN = "SplitFill Publisher"
PUBLISH_TYPES = {
    "Publish": [
        {"name": "statement", "type": "string"},
        {"name": "contentHash", "type": "bytes32"},
        {"name": "publisher", "type": "address"},
        {"name": "expiresAt", "type": "uint256"},
    ]
}
MAX_ATTESTATION_SECONDS = 366 * 24 * 3600


def content_hash(document: str) -> str:
    """keccak256 of a canonical document's UTF-8 bytes."""
    return "0x" + keccak(document.encode()).hex()


def publish_typed_data(
    chain_id: int, content: str, publisher: str, expires_at: int
) -> dict:
    """The full EIP-712 message, as `eth_signTypedData_v4` and eth-account expect it."""
    return {
        "types": {
            "EIP712Domain": [
                {"name": "name", "type": "string"},
                {"name": "version", "type": "string"},
                {"name": "chainId", "type": "uint256"},
            ],
            **PUBLISH_TYPES,
        },
        "primaryType": "Publish",
        "domain": {"name": PUBLISH_DOMAIN, "version": "1", "chainId": chain_id},
        "message": {
            "statement": PUBLISH_STATEMENT,
            "contentHash": bytes.fromhex(content[2:]),
            "publisher": publisher.lower(),
            "expiresAt": expires_at,
        },
    }


def pool_id_from_hash(model: str, content: str) -> str:
    """The pool ID from a content hash. Same framing as `canonical.pool_id`."""
    framed = b"".join(
        len(part).to_bytes(8, "big") + part
        for part in (model.encode(), TEMPLATE_VERSION.encode())
    )
    return "0x" + keccak(framed + bytes.fromhex(content[2:])).hex()
