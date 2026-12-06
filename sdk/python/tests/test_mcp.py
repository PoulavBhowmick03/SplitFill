"""The MCP server in agents/splitfill_mcp.py, offline.

The gateway is a mock transport and the ENS resolver is a stub. What matters: the
read-only tools never need a key, the buy tool is absent unless it is configured,
a mismatched payTo is refused before anything is signed, and the session cap holds.
"""

import importlib.util
import json
from pathlib import Path

import httpx
import pytest
from eth_account import Account

from splitfill import Client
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

SCRIPT = Path(__file__).resolve().parents[3] / "agents" / "splitfill_mcp.py"
NAME = "gateway.splitfill.eth"
spec = importlib.util.spec_from_file_location("splitfill_mcp", SCRIPT)
mcp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mcp)


def resolver(name: str) -> GatewayRecord:
    assert name == NAME
    return GatewayRecord(name=name, endpoint=BASE, pay_to=RECIPIENT, context="{}")


def gateway(quote_pay_to: str, seen: list[httpx.Request]):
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
                            "readers_bucket": "2-4",
                        }
                    ]
                },
            )
        if "PAYMENT-SIGNATURE" not in request.headers:
            body = challenge()
            body["accepts"][0]["payTo"] = quote_pay_to
            return httpx.Response(402, headers={"PAYMENT-REQUIRED": encoded(body)})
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
                "splitfill": {"verified_name": request.headers.get("X-SplitFill-Name")},
            },
            headers={"PAYMENT-RESPONSE": encoded(receipt)},
        )

    return handle


def server(
    tmp_path: Path, quote_pay_to: str = RECIPIENT, buy: bool = False, cap: int = 50_000
):
    seen: list[httpx.Request] = []
    transport = httpx.MockTransport(gateway(quote_pay_to, seen))
    env = {"SPLITFILL_CHAIN_ID": "31337", "SPLITFILL_USDC": ASSET}
    if buy:
        keystore = tmp_path / "k.json"
        keystore.write_text(json.dumps(Account.encrypt(KEY, "pw")))
        password = tmp_path / "pw"
        password.write_text("pw\n")
        env |= {
            "SPLITFILL_BUYER_KEYSTORE": str(keystore),
            "SPLITFILL_BUYER_PASSWORD_FILE": str(password),
            "SPLITFILL_MCP_SESSION_CAP": str(cap),
        }
    instance = mcp.Server(
        env=env,
        resolver=resolver,
        client_factory=lambda url: Client(url, transport=transport),
    )
    return instance, seen


def rpc(instance, method: str, params: dict | None = None, ident: int = 1) -> dict:
    return instance.handle(
        {"jsonrpc": "2.0", "id": ident, "method": method, "params": params or {}}
    )


def tool(instance, name: str, arguments: dict) -> dict:
    reply = rpc(instance, "tools/call", {"name": name, "arguments": arguments})
    return reply["result"]


def payload(result: dict) -> dict:
    return json.loads(result["content"][0]["text"])


def test_initialize_and_notification(tmp_path) -> None:
    instance, _ = server(tmp_path)
    reply = rpc(instance, "initialize", {"protocolVersion": "2025-03-26"})
    assert reply["result"]["protocolVersion"] == "2025-03-26"
    assert reply["result"]["serverInfo"]["name"] == "splitfill"
    assert (
        instance.handle({"jsonrpc": "2.0", "method": "notifications/initialized"})
        is None
    )
    assert rpc(instance, "nope")["error"]["code"] == -32601
    assert instance.handle("junk")["error"]["code"] == -32600


def test_read_only_server_has_no_buy_tool(tmp_path) -> None:
    instance, _ = server(tmp_path)
    names = [item["name"] for item in rpc(instance, "tools/list")["result"]["tools"]]
    assert names == [
        "find_gateway",
        "list_pools",
        "find_pool",
        "list_sections",
        "quote",
    ]
    for spending in ("buy", "read_or_create"):
        result = tool(instance, spending, {})
        assert result["isError"] and "unknown tool" in result["content"][0]["text"]


def test_find_list_and_quote(tmp_path) -> None:
    instance, seen = server(tmp_path)
    found = payload(tool(instance, "find_gateway", {"name": NAME}))
    assert found["endpoint"] == BASE and found["pay_to"] == RECIPIENT
    pools = payload(tool(instance, "list_pools", {"gateway": NAME}))["pools"]
    assert pools[0]["pool_id"] == POOL
    quoted = payload(
        tool(
            instance,
            "quote",
            {
                "gateway": NAME,
                "pool_id": POOL,
                "model": "mock",
                "question": "What changed?",
            },
        )
    )
    assert quoted["accepts"][0]["payTo"] == RECIPIENT
    assert all("PAYMENT-SIGNATURE" not in r.headers for r in seen)


def test_buy_is_listed_when_configured_and_pays(tmp_path) -> None:
    instance, seen = server(tmp_path, buy=True)
    assert "buy" in [
        item["name"] for item in rpc(instance, "tools/list")["result"]["tools"]
    ]
    result = tool(
        instance,
        "buy",
        {
            "gateway": NAME,
            "pool_id": POOL,
            "model": "mock",
            "question": "What changed?",
            "max_amount": 25_000,
            "agent_name": "reader-1.splitfill.eth",
        },
    )
    assert not result["isError"], result
    out = payload(result)
    assert out["answer"] == "An answer."
    assert out["splitfill"]["verified_name"] == "reader-1.splitfill.eth"
    assert out["session_cap_left"] == 25_000  # 50k cap, 25k spent
    assert any("PAYMENT-SIGNATURE" in r.headers for r in seen)


def test_buy_can_ask_for_quoted_lines(tmp_path) -> None:
    instance, seen = server(tmp_path, buy=True)
    args = {
        "gateway": NAME,
        "pool_id": POOL,
        "model": "mock",
        "question": "What changed?",
        "max_amount": 25_000,
    }
    assert not tool(instance, "buy", {**args, "cite": True})["isError"]
    assert not tool(instance, "buy", args)["isError"]
    bodies = [
        json.loads(r.content)
        for r in seen
        if r.url.path == "/v1/chat/completions" and "PAYMENT-SIGNATURE" in r.headers
    ]
    assert [body.get("splitfill", {}).get("cite") for body in bodies] == [True, None]
    assert [body["max_tokens"] for body in bodies] == [256, 16]


def test_buy_refuses_a_different_payto_and_spends_nothing(tmp_path) -> None:
    instance, seen = server(tmp_path, quote_pay_to="0x" + "99" * 20, buy=True)
    args = {
        "gateway": NAME,
        "pool_id": POOL,
        "model": "mock",
        "question": "What changed?",
        "max_amount": 25_000,
    }
    result = tool(instance, "buy", args)
    assert result["isError"] and "refused to pay" in result["content"][0]["text"]
    assert all("PAYMENT-SIGNATURE" not in r.headers for r in seen)
    assert instance._spent == 0  # the reservation was released


def test_buy_enforces_the_session_cap_and_names_only(tmp_path) -> None:
    instance, _ = server(tmp_path, buy=True, cap=10_000)
    args = {
        "gateway": NAME,
        "pool_id": POOL,
        "model": "mock",
        "question": "What changed?",
        "max_amount": 25_000,
    }
    result = tool(instance, "buy", args)
    assert result["isError"] and "session cap" in result["content"][0]["text"]
    url = tool(instance, "buy", args | {"gateway": BASE, "max_amount": 1})
    assert url["isError"] and "ENS name" in url["content"][0]["text"]
    bad = tool(instance, "buy", args | {"max_amount": True})
    assert bad["isError"]


def test_http_transport(tmp_path) -> None:
    instance, _ = server(tmp_path)
    handler = mcp.http_handler(instance)
    from http.server import ThreadingHTTPServer
    import threading
    import urllib.error
    import urllib.request

    httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        url = f"http://127.0.0.1:{httpd.server_port}/mcp"
        body = json.dumps({"jsonrpc": "2.0", "id": 7, "method": "tools/list"}).encode()
        request = urllib.request.Request(
            url, body, {"Content-Type": "application/json"}
        )
        with urllib.request.urlopen(request, timeout=5) as response:
            assert response.status == 200
            assert json.load(response)["result"]["tools"][0]["name"] == "find_gateway"
        with pytest.raises(urllib.error.HTTPError) as error:
            urllib.request.urlopen(urllib.request.Request(url, b"{", {}), timeout=5)
        assert error.value.code == 400
        with pytest.raises(urllib.error.HTTPError) as error:
            urllib.request.urlopen(url, timeout=5)
        assert error.value.code == 405
    finally:
        httpd.shutdown()


def test_allowlist_blocks_other_hosts(tmp_path) -> None:
    instance, seen = server(tmp_path)
    instance.env["SPLITFILL_MCP_ALLOWED_GATEWAYS"] = "gateway.example"
    url = tool(instance, "list_pools", {"gateway": "http://127.0.0.1:18101"})
    assert url["isError"] and "configured gateway hosts" in url["content"][0]["text"]
    named = tool(instance, "list_pools", {"gateway": NAME})  # resolves to BASE
    assert named["isError"]
    assert seen == []  # nothing left the process


def library_pool(number: int, section: str, slug: str, position: int, fill: str):
    return {
        "pool_id": "0x" + fill * 64,
        "model": "mock",
        "template_version": "splitfill-text-v1",
        "epoch": 1,
        "readers_bucket": "1",
        "library": {
            "collection": "EIP",
            "number": number,
            "id": f"EIP-{number}",
            "title": "Set Code for EOAs",
            "section": section,
            "slug": slug,
            "source": f"https://eips.ethereum.org/EIPS/eip-{number}",
            "status": "Final",
            "position": position,
            "reviewed": True,
            "label": "ignored by the client",
        },
    }


def test_find_pool_and_list_sections_by_eip_number(tmp_path) -> None:
    seen: list[httpx.Request] = []
    pools = [
        library_pool(
            7702, "Security Considerations", "security-considerations", 2, "c"
        ),
        library_pool(7702, "Abstract", "abstract", 0, "a"),
        library_pool(7702, "Specification", "specification", 1, "b"),
        library_pool(20, "Abstract", "abstract", 0, "d"),
    ]

    def handle(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        number = request.url.params.get("eip")
        listed = [
            pool
            for pool in pools
            if number is None or pool["library"]["number"] == int(number)
        ]
        return httpx.Response(200, json={"pools": listed})

    transport = httpx.MockTransport(handle)
    instance = mcp.Server(
        env={"SPLITFILL_CHAIN_ID": "31337", "SPLITFILL_USDC": ASSET},
        resolver=resolver,
        client_factory=lambda url: Client(url, transport=transport),
    )
    listed = payload(tool(instance, "list_sections", {"gateway": NAME, "eip": 7702}))
    assert [item["slug"] for item in listed["sections"]] == [
        "abstract",
        "specification",
        "security-considerations",
    ]
    assert seen[-1].url.params["eip"] == "7702"

    exact = payload(
        tool(
            instance,
            "find_pool",
            {"gateway": NAME, "eip": "7702", "section": "Specification"},
        )
    )
    assert [item["pool_id"] for item in exact["matches"]] == ["0x" + "b" * 64]
    assert exact["sections"] == []
    partial = payload(
        tool(
            instance, "find_pool", {"gateway": NAME, "eip": 7702, "section": "security"}
        )
    )
    assert [item["slug"] for item in partial["matches"]] == ["security-considerations"]
    missed = payload(
        tool(instance, "find_pool", {"gateway": NAME, "eip": 7702, "section": "gas"})
    )
    assert missed["matches"] == [] and len(missed["sections"]) == 3
    absent = payload(tool(instance, "find_pool", {"gateway": NAME, "eip": 1}))
    assert absent["matches"] == [] and "no library pools" in absent["next"]
    both = tool(instance, "find_pool", {"gateway": NAME, "eip": 7702, "document": "x"})
    assert both["isError"]
    bad = tool(instance, "list_sections", {"gateway": NAME, "eip": -3})
    assert bad["isError"] and "positive" in bad["content"][0]["text"]
