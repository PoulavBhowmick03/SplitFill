"""The autonomous reader in agents/autonomous_reader.py, offline.

The gateway is a mock transport and the ENS resolver is a stub. What matters: the
policy decides the way its rules say, a mismatched payTo is refused before anything is
signed, and the budget holds.
"""

import importlib.util
import json
from pathlib import Path

import httpx
from eth_hash.auto import keccak

from splitfill import Client
from splitfill.identity import GatewayRecord
from test_client import (
    ASSET,
    BASE,
    KEY,
    RECIPIENT,
    TRANSACTION,
    challenge,
    encoded,
)
from eth_account import Account

SCRIPT = Path(__file__).resolve().parents[3] / "agents" / "autonomous_reader.py"
spec = importlib.util.spec_from_file_location("autonomous_reader", SCRIPT)
agent_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agent_module)
Offer, Rules, decide = agent_module.Offer, agent_module.Rules, agent_module.decide

NAME = "gateway.splitfill.eth"
DOCS = {
    "0x" + "a1" * 32: "First document\n\nThe first public text.",
    "0x" + "b2" * 32: "Second document\n\nThe second public text.",
}


def offer(price=25_000, standalone=100_000, index=3, ok=True) -> Offer:
    return Offer("0x" + "ab" * 32, "t", price, standalone, index, ok)


def test_policy_rules_fire_in_order() -> None:
    rules = Rules(budget=100_000, max_price=60_000, min_saving_pct=30, max_reads=2)
    assert decide(offer(), rules, 100_000, 2).action == "buy"
    assert decide(offer(ok=False), rules, 100_000, 2).rule == "document"
    assert decide(offer(), rules, 100_000, 0).rule == "read limit"
    assert decide(offer(price=70_000), rules, 100_000, 2).rule == "price ceiling"
    assert decide(offer(), rules, 20_000, 2).rule == "budget"
    assert decide(offer(index=1, price=50_000), rules, 100_000, 2).rule == "founder"
    low = decide(offer(price=50_000, standalone=60_000), rules, 100_000, 2)
    assert low.rule == "saving"
    founder_ok = Rules(100_000, 100_000, 30, allow_founder=True)
    assert (
        decide(
            offer(index=1, price=50_000, standalone=100_000), founder_ok, 100_000, 2
        ).action
        == "buy"
    )


def pools_by_hash() -> dict[str, str]:
    return {
        pool_id: "0x" + keccak(text.encode()).hex() for pool_id, text in DOCS.items()
    }


def gateway(quote_pay_to: str, signed: list[httpx.Request], claims: list[dict]):
    hashes = pools_by_hash()
    first, second = list(DOCS)

    def handle(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/v1/pools":
            return httpx.Response(
                200,
                json={
                    "pools": [
                        {
                            "pool_id": pool_id,
                            "model": "mock",
                            "template_version": "splitfill-text-v1",
                            "epoch": 1,
                            "readers_bucket": "2-4",
                            "content_hash": hashes[pool_id],
                        }
                        for pool_id in DOCS
                    ]
                },
            )
        if path.endswith("/document"):
            pool_id = path.split("/")[3]
            return httpx.Response(
                200,
                json={
                    "document": DOCS[pool_id],
                    "content_hash": hashes[pool_id],
                    "bytes": 1,
                },
            )
        if path == "/claim-api/claim":
            claims.append(json.loads(request.content))
            return httpx.Response(
                200,
                json={
                    "name": "scout.gateway.splitfill.eth",
                    "account": "0x",
                    "transactions": ["0x1"],
                },
            )
        pool_id = request.headers["X-SplitFill-Pool"]
        if "PAYMENT-SIGNATURE" not in request.headers:
            body = challenge()
            body["accepts"][0]["payTo"] = quote_pay_to
            body["accepts"][0]["amount"] = "100000" if pool_id == first else "25000"
            body["accepts"][0]["extra"]["splitfill"] = {
                "epoch": 1,
                "index": "1" if pool_id == first else "4",
            }
            return httpx.Response(
                402,
                headers={"PAYMENT-REQUIRED": encoded(body)},
                json={
                    "standalone_prefix_price": "100000",
                    "prefix_price": body["accepts"][0]["amount"],
                },
            )
        signed.append(request)
        receipt = {
            "success": True,
            "network": "eip155:31337",
            "transaction": TRANSACTION,
            "payer": Account.from_key(KEY).address,
            "amount": "25000",
        }
        return httpx.Response(
            200,
            json={
                "choices": [{"message": {"content": "An answer."}}],
                "usage": {"prompt_tokens_details": {"cached_tokens": 16}},
                "splitfill": {
                    "reader_index": 4,
                    "verified_name": request.headers.get("X-SplitFill-Name"),
                },
            },
            headers={"PAYMENT-RESPONSE": encoded(receipt)},
        )

    return handle


class StubResolver:
    def resolve_gateway(self, name: str) -> GatewayRecord:
        assert name == NAME
        return GatewayRecord(name=name, endpoint=BASE, pay_to=RECIPIENT, context="{}")


def build(
    quote_pay_to: str = RECIPIENT,
    budget: int = 150_000,
    dry_run: bool = False,
    claim: str | None = None,
):
    signed: list[httpx.Request] = []
    claims: list[dict] = []
    transport = httpx.MockTransport(gateway(quote_pay_to, signed, claims))
    instance = agent_module.Agent(
        gateway=NAME,
        name="reader-1.splitfill.eth",
        policy_args={"chain_id": 31337, "asset": ASSET},
        rules=Rules(budget=budget, max_price=100_000, min_saving_pct=30, max_reads=3),
        task="Summarize.",
        model="mock",
        key=None if dry_run else KEY,
        resolver=StubResolver(),
        client_factory=lambda url: Client(url, transport=transport),
        http=httpx.Client(transport=transport, base_url=BASE),
        sleep=lambda _s: None,
        dry_run=dry_run,
        claim_label=claim,
    )
    instance.claims = claims
    return instance, signed


def test_buys_the_discounted_pool_and_skips_the_founder_seat() -> None:
    instance, signed = build()
    outcome = instance.run()
    decisions = {e["pool"]: e for e in outcome["trace"] if e["step"] == "decide"}
    first, second = list(DOCS)
    assert decisions[first[:12]]["rule"] == "founder"
    assert decisions[second[:12]]["action"] == "buy"
    assert outcome["summary"]["reads"] == 1
    assert len(signed) == 1
    assert signed[0].headers["X-SplitFill-Name"] == "reader-1.splitfill.eth"
    buys = [e for e in outcome["trace"] if e["step"] == "buy"]
    assert buys and buys[0]["paid"] == 25_000


def test_dry_run_signs_nothing() -> None:
    instance, signed = build(dry_run=True)
    outcome = instance.run()
    assert signed == []
    assert outcome["summary"] == {
        "spent": 0,
        "saved_vs_standalone": 0,
        "reads": 0,
        "dry_run": True,
    }
    assert any(e["step"] == "dry-run" for e in outcome["trace"])


def test_a_payto_that_differs_from_ens_is_refused() -> None:
    instance, signed = build(quote_pay_to="0x" + "99" * 20)
    outcome = instance.run()
    assert signed == []
    refusals = [e for e in outcome["trace"] if e["step"] == "buy" and "refused" in e]
    assert refusals and outcome["summary"]["reads"] == 0


def test_the_budget_holds() -> None:
    instance, signed = build(budget=20_000)
    outcome = instance.run()
    assert signed == []
    skipped = [
        e for e in outcome["trace"] if e["step"] == "decide" and e["rule"] == "budget"
    ]
    assert skipped
    json.dumps(outcome)  # the trace is plain JSON


def test_claims_a_name_with_its_own_signature_then_reads_under_it() -> None:
    instance, signed = build(claim="scout")
    instance.name = None
    outcome = instance.run()
    assert len(instance.claims) == 1
    body = instance.claims[0]
    assert body["label"] == "scout" and body["accountChainId"] == 31337
    assert body["account"] == Account.from_key(KEY).address
    assert body["signature"].startswith("0x") and len(body["signature"]) == 132
    assert [e["name"] for e in outcome["trace"] if e["step"] == "claim"] == [
        "scout.gateway.splitfill.eth"
    ]
    assert signed[0].headers["X-SplitFill-Name"] == "scout.gateway.splitfill.eth"


def test_dry_run_does_not_claim() -> None:
    instance, _ = build(claim="scout", dry_run=True)
    instance.run()
    assert instance.claims == []
