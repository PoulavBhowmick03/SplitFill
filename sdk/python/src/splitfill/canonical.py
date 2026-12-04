"""The v1 text framing shared by the gateway and SDK."""

from typing import Literal, TypedDict

from eth_hash.auto import keccak

TEMPLATE_VERSION = "splitfill-text-v1"

# Rust str::trim uses the Unicode White_Space property. Python's str.strip()
# also removes U+001C–U+001F unless the character set is provided explicitly.
WHITE_SPACE = (
    "\t\n\v\f\r \x85\xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005"
    "\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000"
)


class Message(TypedDict):
    role: Literal["system", "user"]
    content: str


def canonical_document(document: str) -> str:
    """Trim outer whitespace while preserving interior characters."""
    return document.strip(WHITE_SPACE)


def canonical_messages(document: str, question: str) -> list[Message]:
    """Build the document-first chat messages for a public text pool."""
    return [
        {"role": "system", "content": canonical_document(document)},
        {"role": "user", "content": question},
    ]


def pool_id(model: str, document: str) -> str:
    """Return the SplitFill v1 pool ID as hexadecimal bytes32."""
    model_bytes = model.encode()
    version_bytes = TEMPLATE_VERSION.encode()
    framed = (
        len(model_bytes).to_bytes(8, "big")
        + model_bytes
        + len(version_bytes).to_bytes(8, "big")
        + version_bytes
    )
    return "0x" + keccak(framed + keccak(canonical_document(document).encode())).hex()
