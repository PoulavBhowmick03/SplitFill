"""The agents/market_buy.py script, offline, on the gateway-by-ENS-name path.

No network and no chain: the gateway is a mock transport and the ENS resolver is
a stub. What matters is what the script does when the quote asks for a different
payTo than the name resolves to, and that it reports the verified name otherwise.
"""

import argparse
import importlib.util
import json
from pathlib import Path

import httpx
import pytest
from eth_account import Account
from eth_hash.auto import keccak

from splitfill import Client, canonical_document
from splitfill.client import ProtocolError
from splitfill.identity import GatewayRecord
from test_client import (
    ASSET,
    BASE,
    KEY,
    POOL,
    RECIPIENT,
    TRANSACTION,
    challenge,
    encoded,
)

SCRIPT = Path(__file__).resolve().parents[3] / "agents" / "market_buy.py"
NAME = "gateway.splitfill.eth"
READER = "reader-1.splitfill.eth"

spec = importlib.util.spec_from_file_location("market_buy", SCRIPT)
market_buy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(market_buy)


class FakeResolver:
    def resolve_gateway(self, name: str) -> GatewayRecord:
        assert name == NAME
        return GatewayRecord(name=name, endpoint=BASE, pay_to=RECIPIENT)


@pytest.fixture
def setup(tmp_path, monkeypatch):
    document = tmp_path / "doc.txt"
    document.write_text("A public filing.\n")
    content_hash = (
        "0x" + keccak(canonical_document(document.read_text()).encode()).hex()
    )

    keystore = tmp_path / "buyer.json"
    keystore.write_text(json.dumps(Account.encrypt(KEY, "pw")))
    password = tmp_path / "buyer.password"
    password.write_text("pw\n")
    monkeypatch.setenv("SPLITFILL_BUYER_KEYSTORE", str(keystore))
    monkeypatch.setenv("SPLITFILL_BUYER_PASSWORD_FILE", str(password))
    monkeypatch.setenv("SPLITFILL_CHAIN_ID", "31337")
    monkeypatch.setenv("SPLITFILL_USDC", ASSET)
    monkeypatch.setattr(
        market_buy.EnsResolver, "from_rpc", lambda *_a, **_k: FakeResolver()
    )

    seen: list[httpx.Request] = []

    def gateway(quote_pay_to: str):
        def handle(request: httpx.Request) -> httpx.Response:
            seen.append(request)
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
                                "content_hash": content_hash,
                            }
                        ]
                    },
                )
            if "PAYMENT-SIGNATURE" not in request.headers:
                body = challenge()
                body["accepts"][0]["payTo"] = quote_pay_to
                return httpx.Response(402, headers={"PAYMENT-REQUIRED": encoded(body)})
            payer = Account.from_key(KEY).address
            receipt = {
                "success": True,
                "network": "eip155:31337",
                "transaction": TRANSACTION,
                "payer": payer,
                "amount": "25000",
            }
            return httpx.Response(
                200,
                json={
                    "choices": [{"message": {"content": "An answer."}}],
                    "usage": {"prompt_tokens_details": {"cached_tokens": 16}},
                    "splitfill": {
                        "verified_name": request.headers.get("X-SplitFill-Name")
                    },
                },
                headers={"PAYMENT-RESPONSE": encoded(receipt)},
            )

        return handle

    def use(quote_pay_to: str) -> None:
        transport = httpx.MockTransport(gateway(quote_pay_to))
        monkeypatch.setattr(
            market_buy, "Client", lambda url: Client(url, transport=transport)
        )

    def args(operation: Path, agent_name: str | None = None) -> argparse.Namespace:
        return argparse.Namespace(
            gateway=None,
            gateway_name=NAME,
            ens_rpc="http://stub.invalid",
            ens_universal_resolver=market_buy.UNIVERSAL_RESOLVER_ADDRESS,
            agent_name=agent_name,
            model="mock",
            document=document,
            question="What changed?",
            max_amount=25_000,
            operation=operation,
            wait=0,
        )

    return use, args, seen


def test_refuses_a_gateway_that_asks_for_a_different_payto(setup, tmp_path) -> None:
    use, args, seen = setup
    use("0x" + "99" * 20)  # not the address the name resolves to
    operation = tmp_path / "op.json"
    with pytest.raises(ProtocolError, match="approved policy"):
        market_buy.buy(args(operation))
    # Nothing was signed, saved or sent: only the pool lookup and the quote.
    assert not operation.exists()
    assert all("PAYMENT-SIGNATURE" not in r.headers for r in seen)


def test_pays_and_reports_the_verified_name(setup, tmp_path, capsys) -> None:
    use, args, seen = setup
    use(RECIPIENT)  # matches the name
    operation = tmp_path / "op.json"
    market_buy.buy(args(operation, agent_name=READER))
    report = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert report["splitfill"]["verified_name"] == READER
    assert report["receipt"]["transaction"] == TRANSACTION
    assert report["cached_tokens"] == 16
    paid = [r for r in seen if "PAYMENT-SIGNATURE" in r.headers]
    assert paid and paid[0].headers["X-SplitFill-Name"] == READER
