import httpx
import pytest
from ens import ENS
from eth_abi import encode
from eth_utils import keccak
from web3 import Web3
from web3.providers.base import BaseProvider

from splitfill import Client, PaymentPolicy, ReadRequest
from splitfill.client import ProtocolError
from splitfill.identity import (
    ENS_REGISTRY_ADDRESS,
    ZERO_ADDRESS,
    EnsResolver,
    GatewayRecord,
    IdentityError,
    PaymentPreference,
    StaticResolver,
    attach_claim,
    decode_payment_preferences,
    dns_encode,
    encode_erc7930_eip155,
    policy_for,
    sign_name_claim,
)
from test_client import (
    ASSET,
    BASE,
    KEY,
    POOL,
    RECIPIENT,
    challenge,
    encoded,
)

NAME = "gateway.splitfill.eth"
RESOLVER_ADDR = "0x" + "77" * 20


class StubProvider(BaseProvider):
    def __init__(
        self,
        *,
        resolver: str = RESOLVER_ADDR,
        addr: str = RECIPIENT,
        texts: dict[str, str] | None = None,
        data: dict[str, bytes] | None = None,
    ) -> None:
        super().__init__()
        self.resolver = resolver
        self.addr = addr
        self.texts = texts or {}
        self.data = data or {}
        self.calls: list[tuple[str, str]] = []

    def make_request(self, method: str, params):
        if method == "eth_chainId":
            return {"jsonrpc": "2.0", "id": 1, "result": "0x1"}
        if method != "eth_call":
            raise AssertionError(f"unexpected RPC method {method}")
        call = params[0]
        to = call["to"].lower()
        payload = bytes.fromhex(call["data"].removeprefix("0x"))
        selector = payload[:4]
        self.calls.append((to, selector.hex()))

        def sel(sig: str) -> bytes:
            return keccak(text=sig)[:4]

        if to == ENS_REGISTRY_ADDRESS.lower() and selector == sel("resolver(bytes32)"):
            result = encode(["address"], [self.resolver])
            return {"jsonrpc": "2.0", "id": 1, "result": "0x" + result.hex()}
        if to == self.resolver.lower() and selector == sel("addr(bytes32)"):
            result = encode(["address"], [self.addr])
            return {"jsonrpc": "2.0", "id": 1, "result": "0x" + result.hex()}
        if to == self.resolver.lower() and selector == sel("text(bytes32,string)"):
            from eth_abi import decode

            _, key = decode(["bytes32", "string"], payload[4:])
            result = encode(["string"], [self.texts.get(key, "")])
            return {"jsonrpc": "2.0", "id": 1, "result": "0x" + result.hex()}
        if to == self.resolver.lower() and selector == sel("data(bytes32,string)"):
            from eth_abi import decode

            _, key = decode(["bytes32", "string"], payload[4:])
            if key not in self.data:
                return {
                    "jsonrpc": "2.0",
                    "id": 1,
                    "error": {"code": -32000, "message": "not implemented"},
                }
            result = encode(["bytes"], [self.data[key]])
            return {"jsonrpc": "2.0", "id": 1, "result": "0x" + result.hex()}
        raise AssertionError(f"unexpected call to {to} selector {selector.hex()}")


def record(pay_to: str) -> GatewayRecord:
    return GatewayRecord(name=NAME, endpoint=BASE, pay_to=pay_to)


def quote_for(client_pay_to: str):
    body = challenge()
    body["accepts"][0]["payTo"] = client_pay_to
    transport = httpx.MockTransport(
        lambda _: httpx.Response(402, headers={"PAYMENT-REQUIRED": encoded(body)})
    )
    client = Client(BASE, transport=transport)
    quote = client.quote(ReadRequest(pool_id=POOL, model="mock", question="Q?"))
    return client, quote


def test_resolved_pay_to_matches_the_quote() -> None:
    resolver = StaticResolver({NAME: record(RECIPIENT)})
    policy = policy_for(
        resolver.resolve_gateway(NAME), chain_id=31337, asset=ASSET, max_amount=25000
    )
    client, quote = quote_for(RECIPIENT)
    with client:
        assert client.sign(quote, policy, KEY).amount == 25000


def test_pay_to_that_differs_from_the_name_is_refused() -> None:
    resolver = StaticResolver({NAME: record(RECIPIENT)})
    policy = policy_for(
        resolver.resolve_gateway(NAME), chain_id=31337, asset=ASSET, max_amount=25000
    )
    client, quote = quote_for("0x" + "99" * 20)
    with client, pytest.raises(ProtocolError, match="approved policy"):
        client.sign(quote, policy, KEY)


def test_unknown_name_and_missing_env(monkeypatch: pytest.MonkeyPatch) -> None:
    with pytest.raises(IdentityError):
        StaticResolver().resolve_gateway("nobody.eth")
    monkeypatch.delenv("SPLITFILL_GATEWAY_URL", raising=False)
    with pytest.raises(IdentityError):
        StaticResolver.from_env()


def test_ens_resolver_reads_ensip_26_and_31_records() -> None:
    pref = encode_erc7930_eip155(84532, ASSET) + encode_erc7930_eip155(31337)
    provider = StubProvider(
        texts={
            "agent-endpoint[http]": "https://gateway.example.com/",
            "agent-context": '{"role":"kv-cache-gateway"}',
        },
        data={"payment-preference": pref},
    )
    resolver = EnsResolver(Web3(provider))
    resolved = resolver.resolve_gateway(NAME)
    assert resolved.endpoint == "https://gateway.example.com"
    assert resolved.pay_to.lower() == RECIPIENT.lower()
    assert resolved.context == '{"role":"kv-cache-gateway"}'
    assert resolved.payment_preferences == (
        PaymentPreference(chain_id=84532, asset=resolved.payment_preferences[0].asset),
        PaymentPreference(chain_id=31337, asset=None),
    )
    assert resolved.payment_preferences[0].asset.lower() == ASSET.lower()


def test_ens_resolver_rejects_missing_resolver_or_bad_endpoint() -> None:
    no_resolver = EnsResolver(Web3(StubProvider(resolver=ZERO_ADDRESS)))
    with pytest.raises(IdentityError, match="no resolver"):
        no_resolver.resolve_gateway(NAME)

    cleartext_remote = EnsResolver(
        Web3(StubProvider(texts={"agent-endpoint": "http://gateway.example.com"}))
    )
    with pytest.raises(IdentityError, match="invalid endpoint URL"):
        cleartext_remote.resolve_gateway(NAME)


def test_erc7930_rejects_malformed_and_dns_encode_matches_spec() -> None:
    assert dns_encode("a.splitfill.eth") == b"\x01a\x09splitfill\x03eth\x00"
    assert ENS.namehash("a.splitfill.eth")
    good = encode_erc7930_eip155(84532, ASSET)
    assert len(decode_payment_preferences(good)) == 1
    # Trailing garbage or leading zero in chain_ref invalidates the entire record.
    assert decode_payment_preferences(good + b"\x00\x01") == ()
    assert decode_payment_preferences(b"\x00\x01\x00\x00\x02\x00\x01\x00") == ()


def test_sign_name_claim_and_attach_headers() -> None:
    claim = sign_name_claim("Reader-1.splitfill.eth", KEY, expires_at=1_900_000_000)
    assert claim.name == "reader-1.splitfill.eth"
    assert '"chainId": 1' in claim.proof
    seen: list[dict[str, str]] = []

    def handle(request: httpx.Request) -> httpx.Response:
        if "PAYMENT-SIGNATURE" not in request.headers:
            return httpx.Response(
                402, headers={"PAYMENT-REQUIRED": encoded(challenge())}
            )
        seen.append(dict(request.headers))
        return httpx.Response(
            200,
            json={"choices": [], "splitfill": {"verified_name": claim.name}},
            headers={
                "PAYMENT-RESPONSE": encoded(
                    {
                        "success": True,
                        "network": "eip155:31337",
                        "transaction": "0x" + "44" * 32,
                        "payer": claim.account,
                        "amount": "25000",
                    }
                )
            },
        )

    with Client(BASE, transport=httpx.MockTransport(handle)) as client:
        quote = client.quote(ReadRequest(pool_id=POOL, model="mock", question="Q?"))
        pol = PaymentPolicy(
            chain_id=31337, asset=ASSET, recipient=RECIPIENT, max_amount=25000
        )
        signed = attach_claim(client.sign(quote, pol, KEY), claim)
        output, _ = client.submit(signed)
    assert seen[0]["x-splitfill-name"] == "reader-1.splitfill.eth"
    assert seen[0]["x-splitfill-name-proof"] == claim.proof
    assert output["splitfill"]["verified_name"] == "reader-1.splitfill.eth"
