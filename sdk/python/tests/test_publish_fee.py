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


# One payment for the fee and the first read (kind "publish_read").

COST = 100_000
VAULT = "0x" + "33" * 20


def read_settings(fee: int | None = FEE) -> Settings:
    return Settings(
        "http://rpc", "http://f", 84532, ASSET, VAULT, None, COST, None, fee
    )


def publish_read_request(amount: int = COST + FEE, **metadata) -> dict:
    body = request()
    for terms in (body["paymentRequirements"], body["paymentPayload"]["accepted"]):
        terms["amount"] = str(amount)
        terms["extra"]["splitfill"].update(
            {"kind": "publish_read", "cost": str(COST), "fee": str(FEE), "vault": VAULT}
        )
        terms["extra"]["splitfill"].update(metadata)
    body["paymentPayload"]["payload"]["authorization"]["value"] = str(amount)
    return body


def test_publish_read_pays_exactly_cost_plus_fee() -> None:
    publication = Publication.parse(
        publish_read_request(), read_settings(), OPERATOR, NOW
    )
    assert publication.amount == COST + FEE
    assert publication.read_cost == COST
    read = publication.founder_read(1)
    assert (read.index, read.epoch, read.key) == (1, 1, publication.key)
    assert read.fingerprint == publication.fingerprint


@pytest.mark.parametrize("amount", [COST + FEE - 1, COST + FEE + 1, COST, FEE])
def test_publish_read_amount_other_than_cost_plus_fee_is_rejected(amount: int) -> None:
    with pytest.raises(ValueError, match="publish fee"):
        Publication.parse(publish_read_request(amount), read_settings(), OPERATOR, NOW)


@pytest.mark.parametrize(
    "metadata",
    [
        {"fee": str(FEE - 1)},
        {"fee": str(FEE + 1)},
        {"cost": str(COST - 1)},
        {"cost": str(COST + 1)},
        {"vault": "0x" + "44" * 20},
    ],
)
def test_publish_read_wrong_cost_fee_or_vault_is_rejected(metadata: dict) -> None:
    # The total still matches what the terms claim, but a part does not match the bridge.
    claimed = int(metadata.get("cost", COST)) + int(metadata.get("fee", FEE))
    body = publish_read_request(claimed, **metadata)
    with pytest.raises(ValueError):
        Publication.parse(body, read_settings(), OPERATOR, NOW)


def test_publish_read_wrong_content_hash_is_rejected() -> None:
    other = "0x" + keccak(b"another document").hex()
    with pytest.raises(ValueError, match="publish fee"):
        Publication.parse(
            publish_read_request(contentHash=other), read_settings(), OPERATOR, NOW
        )
    body = publish_read_request()
    body["attestation"]["contentHash"] = other
    with pytest.raises(ValueError, match="attestation"):
        Publication.parse(body, read_settings(), OPERATOR, NOW)


def test_publish_read_needs_a_payer_signed_unexpired_attestation() -> None:
    forged = attestation(signer=OTHER, publisher=PAYER.address)
    with pytest.raises(ValueError, match="not signed by the payer"):
        Publication.parse(
            publish_read_request() | {"attestation": forged},
            read_settings(),
            OPERATOR,
            NOW,
        )
    expired = attestation(expires_at=NOW)
    with pytest.raises(ValueError):
        Publication.parse(
            publish_read_request() | {"attestation": expired},
            read_settings(),
            OPERATOR,
            NOW,
        )


def test_publish_read_is_off_when_publishing_is_off() -> None:
    with pytest.raises(ValueError, match="turned off"):
        Publication.parse(publish_read_request(), read_settings(None), OPERATOR, NOW)


def read_payment(index: int, amount: int, **metadata) -> dict:
    terms = {
        "scheme": "exact",
        "network": "eip155:84532",
        "amount": str(amount),
        "asset": ASSET,
        "payTo": OPERATOR,
        "maxTimeoutSeconds": 60,
        "extra": {
            "name": "USDC",
            "version": "2",
            "assetTransferMethod": "eip3009",
            "splitfill": {
                "poolId": pool_id("splitfill-a", DOCUMENT),
                "epoch": 1,
                "index": str(index),
                "cost": str(COST),
                "vault": VAULT,
            }
            | metadata,
        },
    }
    return {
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
                    "value": str(amount),
                    "validAfter": str(NOW - 5),
                    "validBefore": str(NOW + 55),
                    "nonce": "0x" + "44" * 32,
                },
            },
        },
    }


def test_a_stage_one_read_still_needs_exactly_ceil_c_over_n() -> None:
    from serving.facilitated_settlement import Payment

    assert (
        Payment.parse(read_payment(1, COST), read_settings(), OPERATOR).amount == COST
    )
    assert Payment.parse(read_payment(3, 33_334), read_settings(), OPERATOR).index == 3
    for index, amount in [(1, COST + FEE), (2, 50_001), (2, 49_999), (3, 33_333)]:
        with pytest.raises(ValueError):
            Payment.parse(read_payment(index, amount), read_settings(), OPERATOR)
    # A publish_read payment is never accepted as a plain read.
    with pytest.raises((KeyError, ValueError)):
        Payment.parse(publish_read_request(), read_settings(), OPERATOR)


class FakeChain:
    """Just enough of Settlement's chain and facilitator calls to run publish()."""

    def __init__(self, registered: bool = False) -> None:
        self.registered = registered
        self.settled = 0
        self.anchored = 0
        self.transfer_seen = False
        self.anchor_ready = False


def settlement(chain: FakeChain, tmp_path: Path):
    import sqlite3

    from serving.facilitated_settlement import Settlement

    worker = object.__new__(Settlement)
    worker.settings = read_settings()
    worker.journal = sqlite3.connect(tmp_path / "journal.sqlite3", isolation_level=None)
    worker.journal.row_factory = sqlite3.Row
    worker.journal.execute(
        "CREATE TABLE operations (key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, "
        "scan_from INTEGER NOT NULL, payment_tx TEXT, anchor_tx TEXT, anchor_raw TEXT, "
        "anchor_nonce INTEGER)"
    )
    content = "0x" + "11" * 32
    worker.head = lambda tag: {"number": "0x10", "timestamp": hex(NOW)}
    worker.registry_entry = lambda pool: (
        bytes.fromhex(CONTENT[2:]) if chain.registered else bytes(32),
        "",
        "splitfill-a",
        1,
        chain.registered,
    )

    def provider(route, payment):
        if route == "settle":
            chain.settled += 1
        return {"isValid": True, "payer": payment.payer}

    def payment_transaction(payment, row, safe):
        return (content if chain.transfer_seen else None), True

    def open_pool(publication, safe):
        chain.registered = True
        return {"registerTransaction": "0xr", "epochTransaction": "0xe", "epoch": 1}

    def anchor(payment, transfer, safe):
        chain.anchored += 1
        return "0x" + "aa" * 32 if chain.anchor_ready else None

    worker.provider = provider
    worker.payment_transaction = payment_transaction
    worker.open_pool = open_pool
    worker.anchor = anchor
    worker.reader_one_free = lambda pool, epoch: True
    worker.used = lambda payment: True
    return worker


def test_resent_publish_read_resumes_without_a_second_charge(tmp_path: Path) -> None:
    chain = FakeChain()
    worker = settlement(chain, tmp_path)
    publication = Publication.parse(
        publish_read_request(), read_settings(), OPERATOR, NOW
    )
    # The transfer has not confirmed yet.
    assert worker.publish(publication)["settlementStatus"] == "pending"
    chain.transfer_seen = True
    # Registered and opened, but the vault record is still confirming.
    assert worker.publish(publication)["settlementStatus"] == "pending"
    chain.anchor_ready = True
    done = worker.publish(publication)
    assert done["success"] is True
    assert done["amount"] == str(COST + FEE)
    assert (done["readCost"], done["publishFee"], done["index"]) == (
        str(COST),
        str(FEE),
        1,
    )
    assert done["vaultTransaction"] == "0x" + "aa" * 32
    # A lost response and a resend: same answer, still one settle call.
    assert worker.publish(publication) == done
    assert chain.settled == 1


def test_publish_read_refuses_a_registered_document_before_charging(
    tmp_path: Path,
) -> None:
    chain = FakeChain(registered=True)
    worker = settlement(chain, tmp_path)
    publication = Publication.parse(
        publish_read_request(), read_settings(), OPERATOR, NOW
    )
    assert worker.publish(publication) == {
        "success": False,
        "settlementStatus": "exists",
    }
    assert chain.settled == 0
