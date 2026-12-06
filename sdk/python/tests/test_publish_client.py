"""Client.find_pool, Client.publish and Client.read_or_create, and the MCP tools, offline.

A stub gateway checks what a real one would: the attestation recovers to the payer
and names the document, and the fee authorization is signed for the quoted terms.
"""

import base64
import importlib.util
import json
from pathlib import Path

import httpx
import pytest
from eth_account import Account
from eth_account.messages import encode_typed_data

from splitfill import Client, InLibrary, PaymentPolicy, ReadAfterPublishFailed, pool_id
from splitfill.client import TRANSFER, ProtocolError, SettlementUnknown
from splitfill.publish import PUBLISH_STATEMENT, content_hash, publish_typed_data
from test_client import ASSET, BASE, KEY, RECIPIENT, TRANSACTION, encoded

DOCUMENT = "  The Gettysburg Address, as delivered in 1863.  \n"
TEXT = DOCUMENT.strip()
MODEL = "mock"
HASH = content_hash(TEXT)
POOL = pool_id(MODEL, TEXT)
FEE = 10_000
COST = 100_000
NAME = "gateway.splitfill.eth"
PAYER = Account.from_key(KEY).address
CLOCK = 1_800_000_000.0

SCRIPT = Path(__file__).resolve().parents[3] / "agents" / "splitfill_mcp.py"
spec = importlib.util.spec_from_file_location("splitfill_mcp_publish", SCRIPT)
mcp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mcp)


def decode(value: str) -> dict:
    return json.loads(base64.b64decode(value))


class Gateway:
    """A market gateway with publishing on and one optional existing pool."""

    def __init__(
        self,
        *,
        exists=False,
        fee=FEE,
        pool=POOL,
        read_pay_to=RECIPIENT,
        confirming=0,
        single=False,
        cost=COST,
        race=False,
    ):
        # single: the gateway offers one payment for publish and read (stage 2).
        # Without it, it answers 404 like a gateway from before that.
        self.single = single
        self.cost = cost
        # race: someone else publishes the text after our quote, before our payment.
        self.race = race
        self.readers = 1 if exists else 0
        self.listed = exists
        self.fee = fee
        self.pool = pool
        self.read_pay_to = read_pay_to
        self.confirming = confirming
        self.seen: list[httpx.Request] = []
        self.fee_proofs: list[str] = []

    def terms(self, amount: int, scope: dict, pay_to: str = RECIPIENT) -> dict:
        return {
            "scheme": "exact",
            "network": "eip155:31337",
            "amount": str(amount),
            "asset": ASSET,
            "payTo": pay_to,
            "maxTimeoutSeconds": 60,
            "extra": {
                "name": "Test USDC",
                "version": "2",
                "assetTransferMethod": "eip3009",
                "splitfill": {
                    "noncePrefix": "0x" + "ab" * 16,
                    "quoteExpiresAt": int(CLOCK) + 60,
                    **scope,
                },
            },
        }

    def check_fee(
        self, proof: str, amount: int | None = None, resource: str = "/v1/pools"
    ) -> None:
        payment = decode(proof)
        authorization = payment["payload"]["authorization"]
        terms = payment["accepted"]
        signer = Account.recover_message(
            encode_typed_data(
                domain_data={
                    "name": "Test USDC",
                    "version": "2",
                    "chainId": 31337,
                    "verifyingContract": ASSET,
                },
                message_types=TRANSFER,
                message_data=authorization,
            ),
            signature=payment["payload"]["signature"],
        )
        assert signer == PAYER
        expected = self.fee if amount is None else amount
        assert authorization["value"] == str(expected) == terms["amount"]
        assert authorization["nonce"].startswith("0x" + "ab" * 16)
        assert payment["resource"]["url"] == BASE + resource

    def check_attestation(self, header: str | dict) -> None:
        wire = decode(header) if isinstance(header, str) else header
        assert wire["contentHash"] == HASH and wire["publisher"] == PAYER
        typed = publish_typed_data(31337, HASH, PAYER, wire["expiresAt"])
        assert typed["message"]["statement"] == PUBLISH_STATEMENT
        signer = Account.recover_message(
            encode_typed_data(full_message=typed), signature=wire["signature"]
        )
        assert signer == PAYER

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.seen.append(request)
        path = request.url.path
        if path == "/v1/pools" and request.method == "GET":
            pools = []
            if self.listed:
                pools.append(
                    {
                        "pool_id": POOL,
                        "model": MODEL,
                        "content_hash": HASH,
                        "template_version": "splitfill-text-v1",
                        "epoch": 1,
                        "readers_bucket": "1",
                    }
                )
            wanted = request.url.params.get("content_hash")
            return httpx.Response(
                200,
                json={
                    "pools": [p for p in pools if wanted in (None, p["content_hash"])]
                },
            )
        if path == "/v1/pools":
            body = json.loads(request.content)
            assert body["document"] == TEXT and body["model"] == MODEL
            if self.listed:
                return httpx.Response(
                    200,
                    json={
                        "status": "exists",
                        "pool_id": POOL,
                        "content_hash": HASH,
                        "model": MODEL,
                        "epoch": 1,
                        "next_reader": self.readers + 1,
                    },
                )
            if "PAYMENT-SIGNATURE" not in request.headers:
                challenge = {
                    "x402Version": 2,
                    "resource": {"url": BASE + "/v1/pools"},
                    "accepts": [
                        self.terms(
                            self.fee,
                            {
                                "kind": "publish",
                                "poolId": self.pool,
                                "contentHash": HASH,
                                "model": MODEL,
                            },
                        )
                    ],
                }
                return httpx.Response(
                    402,
                    json={"status": "payment_required"},
                    headers={"PAYMENT-REQUIRED": encoded(challenge)},
                )
            proof = request.headers["PAYMENT-SIGNATURE"]
            self.check_fee(proof)
            self.check_attestation(request.headers["X-SplitFill-Attestation"])
            self.fee_proofs.append(proof)
            if self.confirming:
                self.confirming -= 1
                return httpx.Response(202, json={"status": "confirming"})
            self.listed = True
            receipt = {
                "success": True,
                "network": "eip155:31337",
                "transaction": TRANSACTION,
                "payer": PAYER,
                "amount": str(FEE),
            }
            return httpx.Response(
                201,
                json={"status": "published", "pool": {"pool_id": POOL}},
                headers={"PAYMENT-RESPONSE": encoded(receipt)},
            )
        if path == "/v1/chat/completions" and "publish" in (
            json.loads(request.content).get("splitfill") or {}
        ):
            return self.publish_read(request)
        if path == "/v1/chat/completions":
            assert request.headers["X-SplitFill-Pool"] == POOL
            price = -(-COST // (self.readers + 1))
            if "PAYMENT-SIGNATURE" not in request.headers:
                challenge = {
                    "x402Version": 2,
                    "resource": {"url": BASE + "/v1/chat/completions"},
                    "accepts": [
                        self.terms(
                            price, {"poolId": POOL, "epoch": 1}, self.read_pay_to
                        )
                    ],
                }
                return httpx.Response(
                    402, headers={"PAYMENT-REQUIRED": encoded(challenge)}
                )
            self.readers += 1
            receipt = {
                "success": True,
                "network": "eip155:31337",
                "transaction": TRANSACTION,
                "payer": PAYER,
                "amount": str(price),
            }
            return httpx.Response(
                200,
                json={
                    "choices": [{"message": {"content": "Four score."}}],
                    "splitfill": {"reader_index": self.readers},
                },
                headers={"PAYMENT-RESPONSE": encoded(receipt)},
            )
        return httpx.Response(404)

    def publish_read(self, request: httpx.Request) -> httpx.Response:
        if not self.single:
            return httpx.Response(404, json={"error": "pool not found"})
        body = json.loads(request.content)
        spec = body["splitfill"]["publish"]
        assert spec["document"] == TEXT and spec["model"] == MODEL == body["model"]
        assert "X-SplitFill-Pool" not in request.headers
        signed_request = "PAYMENT-SIGNATURE" in request.headers
        if self.race and signed_request:
            self.listed, self.readers = True, 1
        if self.listed:
            # An existing pool answers with its normal quote. Nothing is charged.
            price = -(-COST // (self.readers + 1))
            challenge = {
                "x402Version": 2,
                "resource": {"url": BASE + "/v1/chat/completions"},
                "accepts": [self.terms(price, {"poolId": POOL, "epoch": 1})],
            }
            return httpx.Response(402, headers={"PAYMENT-REQUIRED": encoded(challenge)})
        total = self.cost + self.fee
        if not signed_request:
            challenge = {
                "x402Version": 2,
                "resource": {"url": BASE + "/v1/chat/completions"},
                "accepts": [
                    self.terms(
                        total,
                        {
                            "kind": "publish_read",
                            "poolId": self.pool,
                            "contentHash": HASH,
                            "model": MODEL,
                            "index": "1",
                            "cost": str(COST),
                            "fee": str(self.fee),
                        },
                    )
                ],
            }
            return httpx.Response(
                402,
                json={"kind": "publish_read"},
                headers={"PAYMENT-REQUIRED": encoded(challenge)},
            )
        proof = request.headers["PAYMENT-SIGNATURE"]
        self.check_fee(proof, total, "/v1/chat/completions")
        self.check_attestation(spec["attestation"])
        self.fee_proofs.append(proof)
        if self.confirming:
            self.confirming -= 1
            return httpx.Response(202, json={"status": "confirming"})
        if not self.listed:
            self.listed, self.readers = True, 1
        receipt = {
            "success": True,
            "network": "eip155:31337",
            "transaction": TRANSACTION,
            "payer": PAYER,
            "amount": str(total),
        }
        return httpx.Response(
            200,
            json={
                "choices": [{"message": {"content": "Four score."}}],
                "splitfill": {
                    "pool_id": POOL,
                    "reader_index": 1,
                    "prefix_paid": str(COST),
                    "published": {"transactions": {"payment": TRANSACTION}},
                },
            },
            headers={"PAYMENT-RESPONSE": encoded(receipt)},
        )


def client(gateway: Gateway) -> Client:
    return Client(BASE, transport=httpx.MockTransport(gateway), clock=lambda: CLOCK)


def policy(max_amount: int) -> PaymentPolicy:
    return PaymentPolicy(
        chain_id=31337, asset=ASSET, recipient=RECIPIENT, max_amount=max_amount
    )


def signed(gateway: Gateway) -> list[httpx.Request]:
    return [r for r in gateway.seen if "PAYMENT-SIGNATURE" in r.headers]


def test_find_pool_hashes_the_canonical_text() -> None:
    assert client(Gateway()).find_pool(DOCUMENT) is None
    found = client(Gateway(exists=True)).find_pool(DOCUMENT, model=MODEL)
    assert found is not None and found.pool_id == POOL


def test_publish_signs_the_attestation_and_the_fee() -> None:
    gateway = Gateway()
    result = client(gateway).publish(
        DOCUMENT, MODEL, policy(FEE), KEY, source="Library of Congress"
    )
    assert result.created and result.fee_paid == FEE and result.pool_id == POOL
    assert result.receipt.transaction == TRANSACTION
    assert json.loads(gateway.seen[0].content)["source"] == "Library of Congress"


def test_existing_document_pays_no_fee() -> None:
    gateway = Gateway(exists=True)
    result = client(gateway).publish(DOCUMENT, MODEL, policy(FEE), KEY)
    assert not result.created and result.fee_paid == 0 and result.next_reader == 2
    assert signed(gateway) == []


def test_fee_above_the_budget_is_never_signed() -> None:
    gateway = Gateway(fee=FEE + 1)
    with pytest.raises(ProtocolError, match="policy"):
        client(gateway).publish(DOCUMENT, MODEL, policy(FEE), KEY)
    assert signed(gateway) == []


def test_quote_for_another_document_is_never_signed() -> None:
    gateway = Gateway(pool="0x" + "77" * 32)
    with pytest.raises(ProtocolError, match="another document"):
        client(gateway).publish(DOCUMENT, MODEL, policy(FEE), KEY)
    assert signed(gateway) == []


def test_confirming_publish_resends_the_same_signed_request() -> None:
    gateway = Gateway(confirming=2)
    waits: list[float] = []
    result = client(gateway).publish(
        DOCUMENT, MODEL, policy(FEE), KEY, sleep=waits.append
    )
    assert result.created and len(waits) == 2
    assert len(set(gateway.fee_proofs)) == 1 and len(gateway.fee_proofs) == 3


def test_publish_still_confirming_raises_without_signing_again() -> None:
    gateway = Gateway(confirming=1_000)
    with pytest.raises(SettlementUnknown, match="resend the same request"):
        client(gateway).publish(
            DOCUMENT, MODEL, policy(FEE), KEY, wait_seconds=0, sleep=lambda _: None
        )
    assert len(set(gateway.fee_proofs)) == 1


def test_read_or_create_publishes_then_reads_first_at_full_price() -> None:
    gateway = Gateway()
    out = client(gateway).read_or_create(
        DOCUMENT, MODEL, "Who spoke?", policy(FEE + COST), KEY
    )
    assert out["published"] and out["publish_fee"] == FEE
    assert out["read_paid"] == COST and out["spent"] == FEE + COST
    assert out["answer"] == "Four score." and out["splitfill"]["reader_index"] == 1
    # The gateway did not offer one payment, so the fee and the read were paid apart.
    assert not out["single_payment"] and len(signed(gateway)) == 2


# ----- one payment for publish and read ---------------------------------------


def test_one_payment_publishes_and_reads_first_for_cost_plus_fee() -> None:
    gateway = Gateway(single=True)
    out = client(gateway).read_or_create(
        DOCUMENT, MODEL, "Who spoke?", policy(FEE + COST), KEY, source="LoC"
    )
    assert out["single_payment"] and out["published"]
    assert out["publish_fee"] == FEE and out["read_paid"] == COST
    assert out["spent"] == FEE + COST and out["answer"] == "Four score."
    assert out["receipt"].amount == str(FEE + COST)
    assert out["publish_transactions"] == {"payment": TRANSACTION}
    # One signed request, and nothing went through POST /v1/pools.
    assert len(signed(gateway)) == 1
    assert not any(
        r.url.path == "/v1/pools" and r.method == "POST" for r in gateway.seen
    )
    spec = json.loads(signed(gateway)[0].content)["splitfill"]["publish"]
    assert spec["source"] == "LoC"


def test_one_payment_above_max_amount_is_never_signed() -> None:
    gateway = Gateway(single=True)
    with pytest.raises(ProtocolError, match="policy"):
        client(gateway).read_or_create(
            DOCUMENT, MODEL, "Who spoke?", policy(FEE + COST - 1), KEY
        )
    assert signed(gateway) == []


def test_one_payment_fee_above_the_ceiling_is_never_signed() -> None:
    gateway = Gateway(single=True, fee=FEE + 1)
    with pytest.raises(ProtocolError, match="ceiling"):
        client(gateway).read_or_create(
            DOCUMENT, MODEL, "Who spoke?", policy(10 * COST), KEY, max_fee=FEE
        )
    assert signed(gateway) == []


def test_one_payment_quote_for_another_document_is_never_signed() -> None:
    gateway = Gateway(single=True, pool="0x" + "77" * 32)
    with pytest.raises(ProtocolError, match="another document"):
        client(gateway).read_or_create(
            DOCUMENT, MODEL, "Who spoke?", policy(10 * COST), KEY
        )
    assert signed(gateway) == []


def test_one_payment_that_does_not_add_up_is_never_signed() -> None:
    # The terms ask for more than the cost and fee they name.
    gateway = Gateway(single=True, cost=COST + 1)
    with pytest.raises(ProtocolError, match="C \\+ fee"):
        client(gateway).read_or_create(
            DOCUMENT, MODEL, "Who spoke?", policy(10 * COST), KEY
        )
    assert signed(gateway) == []


def test_one_payment_confirming_resends_the_same_signed_request() -> None:
    gateway = Gateway(single=True, confirming=2)
    waits: list[float] = []
    out = client(gateway).read_or_create(
        DOCUMENT, MODEL, "Who spoke?", policy(FEE + COST), KEY, sleep=waits.append
    )
    assert out["spent"] == FEE + COST and len(waits) == 2
    assert len(set(gateway.fee_proofs)) == 1 and len(gateway.fee_proofs) == 3


def test_one_payment_after_someone_else_published_reads_as_reader_two() -> None:
    gateway = Gateway(single=True, race=True)
    out = client(gateway).read_or_create(
        DOCUMENT, MODEL, "Who spoke?", policy(FEE + COST), KEY
    )
    # The signed C + fee was refused before charging; the read is the normal one.
    assert not out["published"] and out["publish_fee"] == 0
    assert out["read_paid"] == COST // 2 and out["spent"] == COST // 2


def test_read_or_create_on_an_existing_pool_reads_at_half_price() -> None:
    gateway = Gateway(exists=True)
    out = client(gateway).read_or_create(
        DOCUMENT, MODEL, "Who spoke?", policy(COST), KEY
    )
    assert not out["published"] and out["publish_fee"] == 0
    assert out["read_paid"] == COST // 2
    assert not any(
        r.method == "POST" and r.url.path == "/v1/pools" for r in gateway.seen
    )


def test_budget_covers_fee_and_read_together() -> None:
    gateway = Gateway()
    with pytest.raises(ReadAfterPublishFailed) as error:
        client(gateway).read_or_create(DOCUMENT, MODEL, "Who spoke?", policy(COST), KEY)
    assert error.value.publication.fee_signed == FEE
    assert gateway.readers == 0  # the read at C was over what was left


# ----- MCP --------------------------------------------------------------------


def server(tmp_path: Path, gateway: Gateway, buy: bool = True, cap: int = 200_000):
    env = {"SPLITFILL_CHAIN_ID": "31337", "SPLITFILL_USDC": ASSET}
    if buy:
        keystore = tmp_path / "k.json"
        keystore.write_text(json.dumps(Account.encrypt(KEY, "pw")))
        (tmp_path / "pw").write_text("pw\n")
        env |= {
            "SPLITFILL_BUYER_KEYSTORE": str(keystore),
            "SPLITFILL_BUYER_PASSWORD_FILE": str(tmp_path / "pw"),
            "SPLITFILL_MCP_SESSION_CAP": str(cap),
        }
    return mcp.Server(
        env=env,
        resolver=lambda name: mcp_record(name),
        client_factory=lambda url: client(gateway),
    )


def mcp_record(name: str):
    from splitfill.identity import GatewayRecord

    assert name == NAME
    return GatewayRecord(name=name, endpoint=BASE, pay_to=RECIPIENT, context="{}")


def call(instance, name: str, arguments: dict) -> dict:
    reply = instance.handle(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": name, "arguments": arguments},
        }
    )
    return reply["result"]


def data(result: dict) -> dict:
    return json.loads(result["content"][0]["text"])


ARGS = {"gateway": NAME, "document": DOCUMENT, "model": MODEL, "question": "Who spoke?"}


def test_mcp_find_pool_is_read_only(tmp_path) -> None:
    gateway = Gateway()
    instance = server(tmp_path, gateway, buy=False)
    out = data(call(instance, "find_pool", {"gateway": NAME, "document": DOCUMENT}))
    assert out["pool"] is None and out["content_hash"] == HASH
    assert signed(gateway) == []
    names = [t["name"] for t in instance.tools()]
    assert "read_or_create" not in names and "buy" not in names


def test_mcp_read_or_create_spends_within_max_amount_and_the_cap(tmp_path) -> None:
    gateway = Gateway()
    instance = server(tmp_path, gateway, cap=200_000)
    assert "read_or_create" in [t["name"] for t in instance.tools()]
    missing = call(instance, "read_or_create", ARGS)
    assert missing["isError"] and "max_amount" in missing["content"][0]["text"]
    result = call(instance, "read_or_create", ARGS | {"max_amount": FEE + COST})
    assert not result["isError"], result
    out = data(result)
    assert out["published"] and out["spent"] == FEE + COST
    assert out["session_cap_left"] == 200_000 - FEE - COST


def test_mcp_read_or_create_respects_the_session_cap(tmp_path) -> None:
    gateway = Gateway()
    instance = server(tmp_path, gateway, cap=FEE)
    result = call(instance, "read_or_create", ARGS | {"max_amount": FEE + COST})
    assert result["isError"] and "session cap" in result["content"][0]["text"]
    url = call(instance, "read_or_create", ARGS | {"gateway": BASE, "max_amount": 1})
    assert url["isError"] and "ENS name" in url["content"][0]["text"]
    assert gateway.seen == []


def test_mcp_counts_a_paid_fee_when_the_read_is_refused(tmp_path) -> None:
    gateway = Gateway(read_pay_to="0x" + "99" * 20)
    instance = server(tmp_path, gateway, cap=200_000)
    out = data(call(instance, "read_or_create", ARGS | {"max_amount": FEE + COST}))
    assert out["published"] and out["answer"] is None and out["spent"] == FEE
    assert instance._spent == FEE


def test_mcp_read_or_create_uses_one_payment_when_offered(tmp_path) -> None:
    gateway = Gateway(single=True)
    instance = server(tmp_path, gateway, cap=200_000)
    out = data(call(instance, "read_or_create", ARGS | {"max_amount": FEE + COST}))
    assert out["single_payment"] and out["spent"] == FEE + COST
    assert out["session_cap_left"] == 200_000 - FEE - COST
    assert len(signed(gateway)) == 1
    # max_amount must cover C + fee. Below it nothing is signed and nothing is counted.
    fresh = Gateway(single=True)
    other = server(tmp_path, fresh, cap=200_000)
    over = call(other, "read_or_create", ARGS | {"max_amount": FEE + COST - 1})
    assert over["isError"] and "refused to pay" in over["content"][0]["text"]
    assert signed(fresh) == [] and other._spent == 0


def test_mcp_refused_fee_releases_the_reservation(tmp_path) -> None:
    gateway = Gateway(fee=FEE * 100)
    instance = server(tmp_path, gateway)
    result = call(instance, "read_or_create", ARGS | {"max_amount": FEE + COST})
    assert result["isError"] and "refused to pay" in result["content"][0]["text"]
    assert instance._spent == 0 and signed(gateway) == []


class LibraryGateway(Gateway):
    """The text is a spec the operator already serves as library section pools."""

    SECTIONS = [
        {
            "pool_id": "0x" + "b" * 64,
            "model": MODEL,
            "section": "Specification",
            "slug": "specification",
            "source": "https://eips.ethereum.org/EIPS/eip-7702",
        }
    ]

    def __call__(self, request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            self.seen.append(request)
            return httpx.Response(
                409,
                json={
                    "error": "this spec is in the operator's library",
                    "status": "in_library",
                    "library": {"id": "EIP-7702", "number": 7702, "title": "x"},
                    "sections": self.SECTIONS,
                    "charged": False,
                },
            )
        return super().__call__(request)


def test_a_library_spec_is_never_published_or_paid() -> None:
    for single in (False, True):
        gateway = LibraryGateway(single=single)
        with pytest.raises(InLibrary) as raised:
            client(gateway).read_or_create(
                DOCUMENT,
                MODEL,
                "Who spoke?",
                policy(FEE + COST),
                KEY,
                source="https://eips.ethereum.org/EIPS/eip-7702",
            )
        assert raised.value.sections == LibraryGateway.SECTIONS
        assert raised.value.library["id"] == "EIP-7702"
        assert signed(gateway) == []


def test_mcp_read_or_create_points_at_the_library(tmp_path) -> None:
    gateway = LibraryGateway(single=True)
    instance = server(tmp_path, gateway, cap=200_000)
    result = call(instance, "read_or_create", ARGS | {"max_amount": FEE + COST})
    assert not result["isError"], result
    out = data(result)
    assert out["spent"] == 0 and out["sections"] == LibraryGateway.SECTIONS
    assert out["session_cap_left"] == 200_000
    assert signed(gateway) == []
