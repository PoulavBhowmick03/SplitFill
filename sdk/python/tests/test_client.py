import base64
import json

import httpx
import pytest
from eth_account import Account
from eth_account.messages import encode_typed_data

from splitfill import Client, PaymentPolicy, ReadRequest, SettlementUnknown
from splitfill.client import ProtocolError, TRANSFER

BASE = "http://127.0.0.1:8080"
ENDPOINT = BASE + "/v1/chat/completions"
POOL = "0x" + "11" * 32
ASSET = "0x" + "22" * 20
RECIPIENT = "0x" + "33" * 20
TRANSACTION = "0x" + "44" * 32
KEY = bytes.fromhex("55" * 32)
NETWORK = "eip155:31337"


def encoded(value: dict) -> str:
    return base64.b64encode(json.dumps(value).encode()).decode()


def challenge() -> dict:
    return {
        "x402Version": 2,
        "resource": {"url": ENDPOINT},
        "accepts": [
            {
                "scheme": "exact",
                "network": NETWORK,
                "amount": "25000",
                "asset": ASSET,
                "payTo": RECIPIENT,
                "maxTimeoutSeconds": 60,
                "extra": {
                    "name": "Test USDC",
                    "version": "2",
                    "splitfill": {"epoch": 1},
                },
            }
        ],
    }


def policy(max_amount: int = 25000) -> PaymentPolicy:
    return PaymentPolicy(
        chain_id=31337, asset=ASSET, recipient=RECIPIENT, max_amount=max_amount
    )


def test_discovery_signing_and_explicit_reconciliation() -> None:
    submitted = []

    def handle(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/pools":
            return httpx.Response(
                200,
                json={
                    "pools": [
                        {
                            "pool_id": POOL,
                            "model": "mock",
                            "template_version": "splitfill-text-v1",
                            "epoch": 1,
                            "readers_bucket": "0",
                        }
                    ]
                },
            )
        assert str(request.url) == ENDPOINT
        assert request.headers["X-SplitFill-Pool"] == POOL
        assert json.loads(request.content)["messages"] == [
            {"role": "user", "content": "What changed?"}
        ]
        proof = request.headers.get("PAYMENT-SIGNATURE")
        if proof is None:
            return httpx.Response(
                402, headers={"PAYMENT-REQUIRED": encoded(challenge())}
            )
        submitted.append(proof)
        payment = json.loads(base64.b64decode(proof))
        assert payment["accepted"] == challenge()["accepts"][0]
        auth = payment["payload"]["authorization"]
        message = encode_typed_data(
            domain_data={
                "name": "Test USDC",
                "version": "2",
                "chainId": 31337,
                "verifyingContract": ASSET,
            },
            message_types=TRANSFER,
            message_data=auth,
        )
        assert (
            Account.recover_message(message, signature=payment["payload"]["signature"])
            == auth["from"]
        )
        if len(submitted) == 1:
            return httpx.Response(503)
        receipt = {
            "success": True,
            "network": NETWORK,
            "transaction": TRANSACTION,
            "payer": auth["from"],
            "amount": "25000",
        }
        return httpx.Response(
            200, json={"choices": []}, headers={"PAYMENT-RESPONSE": encoded(receipt)}
        )

    with Client(BASE, transport=httpx.MockTransport(handle)) as client:
        pool = client.pools()[0]
        quote = client.quote(
            ReadRequest(
                pool_id=pool.pool_id, model=pool.model, question="What changed?"
            )
        )
        with pytest.raises(ProtocolError, match="approved policy"):
            client.sign(quote, policy(24999), KEY)
        signed = client.sign(quote, policy(), KEY)
        assert not submitted
        with pytest.raises(SettlementUnknown, match="503"):
            client.submit(signed)
        assert len(submitted) == 1
        output, receipt = client.submit(signed)
    assert output == {"choices": []} and receipt.transaction == TRANSACTION
    assert len(submitted) == 2 and submitted[0] == submitted[1]


def test_quote_resource_and_remote_cleartext_are_rejected() -> None:
    with pytest.raises(ValueError, match="HTTPS"):
        Client("http://example.com")
    response = challenge()
    response["resource"] = {"url": "https://example.com/v1/chat/completions"}
    with Client(
        BASE,
        transport=httpx.MockTransport(
            lambda _: httpx.Response(
                402, headers={"PAYMENT-REQUIRED": encoded(response)}
            )
        ),
    ) as client:
        with pytest.raises(ProtocolError, match="resource URL"):
            client.quote(
                ReadRequest(pool_id=POOL, model="mock", question="What changed?")
            )
