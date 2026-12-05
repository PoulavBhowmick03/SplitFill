"""The bridge accepts a publish fee only with matching terms and a payer-signed attestation."""

import copy
import sys
from pathlib import Path

import pytest
from eth_account import Account
from eth_hash.auto import keccak
from splitfill import pool_id

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from serving.facilitated_settlement import Publication, Settings  # noqa: E402
from splitfill.publish import (  # noqa: E402
    PUBLISH_STATEMENT,
    pool_id_from_hash as publish_pool_id,
    publish_typed_data,
)

NOW = 1_800_000_000
FEE = 10_000
OPERATOR = "0x" + "22" * 20
ASSET = "0x" + "11" * 20
PAYER = Account.from_key(b"\x01" * 32)
OTHER = Account.from_key(b"\x02" * 32)
DOCUMENT = "Four score and seven years ago."
CONTENT = "0x" + keccak(DOCUMENT.encode()).hex()


def settings(fee: int | None = FEE) -> Settings:
    return Settings(
        "http://rpc", "http://f", 84532, ASSET, "0x" + "33" * 20, None, 1, None, fee
    )


def attestation(signer=PAYER, publisher=None, expires_at=NOW + 3600) -> dict:
    publisher = publisher or signer.address
    signed = Account.sign_typed_data(
        signer.key,
        full_message=publish_typed_data(84532, CONTENT, publisher, expires_at),
    )
    return {
        "publisher": publisher,
        "contentHash": CONTENT,
        "expiresAt": expires_at,
        "signature": "0x" + signed.signature.hex(),
    }


def request(**changes) -> dict:
    terms = {
        "scheme": "exact",
        "network": "eip155:84532",
        "amount": str(FEE),
        "asset": ASSET,
        "payTo": OPERATOR,
        "maxTimeoutSeconds": 60,
        "extra": {
            "name": "USDC",
            "version": "2",
            "assetTransferMethod": "eip3009",
            "splitfill": {
                "kind": "publish",
                "poolId": pool_id("splitfill-a", DOCUMENT),
                "contentHash": CONTENT,
                "model": "splitfill-a",
            },
        },
    }
    body = {
        "x402Version": 2,
        "paymentRequirements": terms,
        "paymentPayload": {
            "x402Version": 2,
            "accepted": copy.deepcopy(terms),
            "payload": {
                "signature": "0x" + "11" * 65,
                "authorization": {
                    "from": PAYER.address,
                    "to": OPERATOR,
                    "value": str(FEE),
                    "validAfter": str(NOW - 5),
                    "validBefore": str(NOW + 55),
                    "nonce": "0x" + "44" * 32,
                },
            },
        },
        "attestation": attestation(),
        "uri": "https://www.splitfill.xyz/v1/pools/x/document",
    }
    body.update(changes)
    return body


def parse(body: dict, config: Settings | None = None) -> Publication:
    return Publication.parse(body, config or settings(), OPERATOR, NOW)


def test_pool_id_from_content_hash_matches_the_sdk() -> None:
    assert publish_pool_id("splitfill-a", CONTENT) == pool_id("splitfill-a", DOCUMENT)


def test_valid_publish_request() -> None:
    publication = parse(request())
    assert publication.payer == PAYER.address.lower()
    assert publication.amount == FEE
    assert publication.content_hash == CONTENT
    assert publication.request["paymentRequirements"]["extra"]["splitfill"]["kind"] == (
        "publish"
    )
    assert PUBLISH_STATEMENT.startswith("I confirm this document is public")


def test_publishing_off_rejects_everything() -> None:
    with pytest.raises(ValueError, match="turned off"):
        parse(request(), settings(None))


@pytest.mark.parametrize("amount", [FEE - 1, FEE + 1])
def test_fee_other_than_the_configured_fee_is_rejected(amount: int) -> None:
    body = request()
    for terms in (body["paymentRequirements"], body["paymentPayload"]["accepted"]):
        terms["amount"] = str(amount)
    body["paymentPayload"]["payload"]["authorization"]["value"] = str(amount)
    with pytest.raises(ValueError, match="publish fee"):
        parse(body)


def test_authorization_below_the_quoted_fee_is_rejected() -> None:
    body = request()
    body["paymentPayload"]["payload"]["authorization"]["value"] = str(FEE - 1)
    with pytest.raises(ValueError, match="publish fee"):
        parse(body)


def test_missing_fee_authorization_is_rejected() -> None:
    body = request()
    del body["paymentPayload"]["payload"]["authorization"]
    with pytest.raises(KeyError):
        parse(body)


def test_a_read_payment_is_not_a_publish_fee() -> None:
    body = request()
    for terms in (body["paymentRequirements"], body["paymentPayload"]["accepted"]):
        terms["extra"]["splitfill"]["kind"] = "read"
    with pytest.raises(ValueError):
        parse(body)


def test_attestation_must_be_signed_by_the_payer() -> None:
    forged = attestation(signer=OTHER, publisher=PAYER.address)
    with pytest.raises(ValueError, match="not signed by the payer"):
        parse(request(attestation=forged))
    with pytest.raises(ValueError, match="does not match the payer"):
        parse(request(attestation=attestation(signer=OTHER)))


def test_attestation_expiry_is_at_most_one_year() -> None:
    with pytest.raises(ValueError):
        parse(request(attestation=attestation(expires_at=NOW)))
    with pytest.raises(ValueError):
        parse(request(attestation=attestation(expires_at=NOW + 367 * 24 * 3600)))


def test_document_uri_must_be_https() -> None:
    with pytest.raises(ValueError, match="URI"):
        parse(request(uri="ftp://example.org/doc"))
