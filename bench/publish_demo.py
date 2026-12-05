"""Publish a new public document by paying its fee, then read it as reader 1, on Anvil."""

import argparse
import base64
import json
import os
import secrets
import subprocess
import tempfile
import time
from contextlib import ExitStack
from pathlib import Path

import httpx
from splitfill import Client, PaymentPolicy, ReadRequest, canonical_document, pool_id
from eth_account import Account
from eth_hash.auto import keccak

from facilitated_demo import provider, serve
from local_chain import COST, MNEMONIC, ROOT, LocalChain, port, stop, wait_http
from serving.facilitated_settlement import Settings, Settlement

FEE = 10_000
DOCUMENT = (ROOT / "fixtures/docs/gettysburg-address.txt").read_text()
SECOND = (ROOT / "fixtures/docs/eip-3009.txt").read_text()
THIRD = (ROOT / "fixtures/docs/arxiv-2502.07776.txt").read_text()
TRANSFER = {
    "TransferWithAuthorization": [
        {"name": "from", "type": "address"},
        {"name": "to", "type": "address"},
        {"name": "value", "type": "uint256"},
        {"name": "validAfter", "type": "uint256"},
        {"name": "validBefore", "type": "uint256"},
        {"name": "nonce", "type": "bytes32"},
    ]
}


class FirstOpenPending(Settlement):
    """Report the first registration as still confirming, as a slow chain would."""

    held = True

    def open_pool(self, publication, safe: int):
        if self.held:
            self.held = False
            return None
        return super().open_pool(publication, safe)


def key(number: int) -> bytes:
    return Account.from_mnemonic(MNEMONIC, account_path=f"m/44'/60'/0'/0/{number}").key


def sign_fee(challenge: dict, private_key: bytes) -> str:
    """Sign the quoted EIP-3009 fee authorization, as an agent's wallet would."""
    terms = challenge["accepts"][0]
    scope = terms["extra"]["splitfill"]
    authorization = {
        "from": Account.from_key(private_key).address,
        "to": terms["payTo"],
        "value": terms["amount"],
        "validAfter": str(int(time.time()) - 5),
        "validBefore": str(scope["quoteExpiresAt"]),
        "nonce": scope["noncePrefix"] + secrets.token_hex(16),
    }
    signature = Account.sign_typed_data(
        private_key,
        domain_data={
            "name": terms["extra"]["name"],
            "version": terms["extra"]["version"],
            "chainId": int(terms["network"].split(":")[1]),
            "verifyingContract": terms["asset"],
        },
        message_types=TRANSFER,
        message_data=authorization,
    )
    payload = {
        "x402Version": 2,
        "resource": challenge["resource"],
        "accepted": terms,
        "payload": {
            "signature": "0x" + signature.signature.hex(),
            "authorization": authorization,
        },
    }
    return base64.b64encode(json.dumps(payload).encode()).decode()


def sign_attestation(
    template: dict, private_key: bytes, claimed: str | None = None
) -> str:
    """Fill the gateway's attestation template and sign it."""
    publisher = claimed or Account.from_key(private_key).address
    expires_at = int(time.time()) + 30 * 24 * 3600
    typed = template["typed_data"]
    message = {**typed["message"], "publisher": publisher, "expiresAt": expires_at}
    signature = Account.sign_typed_data(
        private_key,
        domain_data=typed["domain"],
        message_types=typed["types"],
        message_data=message,
    )
    wire = {
        "publisher": publisher,
        "contentHash": message["contentHash"],
        "expiresAt": expires_at,
        "signature": "0x" + signature.signature.hex(),
    }
    return base64.b64encode(json.dumps(wire).encode()).decode()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    Account.enable_unaudited_hdwallet_features()
    model = "mock"

    with ExitStack() as stack:
        scratch = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        log = stack.enter_context(args.output.with_suffix(".log").open("w"))

        def start(*command: str, cwd: Path = ROOT, env: dict | None = None):
            process = subprocess.Popen(
                command, cwd=cwd, env=env, stdout=log, stderr=log
            )
            stack.callback(stop, process)
            return process

        engine = port()
        upstream = f"http://127.0.0.1:{engine}"
        start(
            str(ROOT / "serving/mock-vllm/.venv/bin/python"),
            "-m",
            "mock_vllm",
            "--port",
            str(engine),
            "--zmq",
            "tcp://127.0.0.1:*",
            cwd=ROOT / "serving/mock-vllm",
        )
        wait_http(upstream + "/metrics")
        chain = LocalChain.start(start, 3)
        operator = Account.from_mnemonic(MNEMONIC)
        bridge = FirstOpenPending(
            Settings(
                chain.rpc,
                serve(stack, provider(chain, [], inject_failures=False)),
                31337,
                chain.token,
                chain.vault,
                None,
                COST,
                None,
                FEE,
            ),
            operator,
            scratch / "settlement.sqlite3",
        )
        stack.callback(bridge.close)
        facilitator = serve(stack, bridge.server(port()))
        address = port()
        base = f"http://127.0.0.1:{address}"
        admin = secrets.token_hex(32)
        blocklist = scratch / "blocklist.txt"
        env = {
            **os.environ,
            "VLLM_URL": upstream,
            "SPLITFILL_BIND": f"127.0.0.1:{address}",
            "SPLITFILL_PUBLIC_URL": base,
            "SPLITFILL_MARKET_CATALOG": str(scratch / "catalog"),
            "SPLITFILL_MARKET_ADMIN_TOKEN": admin,
            "SPLITFILL_REGISTRY": chain.registry,
            "SPLITFILL_CHAIN_ID": "31337",
            "SPLITFILL_SALT_SECRET": secrets.token_hex(32),
            "SPLITFILL_FACILITATOR_URL": facilitator,
            "SPLITFILL_RPC_URL": chain.rpc,
            "SPLITFILL_VAULT": chain.vault,
            "SPLITFILL_USDC": chain.token,
            "SPLITFILL_PAY_TO": chain.operator,
            "SPLITFILL_PREFIX_COST": str(COST),
            "SPLITFILL_TOKEN_NAME": "SplitFill Test USDC",
            "SPLITFILL_TOKEN_VERSION": "2",
            "SPLITFILL_SETTLEMENT_MODE": "facilitated",
            "SPLITFILL_DISCOVERY_DELAY_SECONDS": "0",
            "SPLITFILL_PUBLISH_ENABLED": "true",
            "SPLITFILL_PUBLISH_FEE": str(FEE),
            "SPLITFILL_PUBLISH_MAX": "2",
            "SPLITFILL_PUBLISH_MODELS": model,
            "SPLITFILL_PUBLISH_BLOCKLIST": str(blocklist),
        }
        for name in ("VLLM_KV_EVENTS", "SPLITFILL_RENT_INITIAL_BALANCE"):
            env.pop(name, None)

        def gateway():
            process = start(str(ROOT / "target/debug/splitfill-gateway"), env=env)
            wait_http(base + "/healthz")
            return process

        process = gateway()
        wire = stack.enter_context(
            httpx.Client(base_url=base, timeout=60, trust_env=False)
        )
        sdk = stack.enter_context(Client(base))

        document = canonical_document(DOCUMENT)
        content = "0x" + keccak(document.encode()).hex()
        identity = pool_id(model, document)
        body = {"document": DOCUMENT, "model": model, "source": "Bliss copy, test"}

        def balance(account: str) -> int:
            raw = chain.call(chain.token, "balanceOf(address)(uint256)", account)
            return int(raw.split()[0])

        def registered() -> bool:
            raw = chain.call(
                chain.registry,
                "pools(bytes32)(bytes32,string,string,uint256,bool)",
                identity,
            )
            return raw.splitlines()[0] != "0x" + "00" * 32

        # Limits that hold before anything is signed.
        assert (
            wire.post("/v1/pools", json={**body, "model": "other"}).status_code == 400
        )
        large = {**body, "document": "x" * (16 * 1024 + 1)}
        assert wire.post("/v1/pools", json=large).status_code == 400
        assert (
            wire.post("/v1/pools", json={**body, "url": "https://x"}).status_code == 422
        )

        # 1. No pool yet: the gateway quotes the fee and the attestation to sign.
        quoted = wire.post("/v1/pools", json=body)
        assert quoted.status_code == 402, quoted.text
        offer = quoted.json()
        challenge = json.loads(base64.b64decode(quoted.headers["PAYMENT-REQUIRED"]))
        assert offer["pool_id"] == identity and offer["content_hash"] == content
        assert offer["publish_fee"] == str(FEE)
        assert challenge["accepts"][0]["amount"] == str(FEE)
        assert challenge["accepts"][0]["payTo"].lower() == chain.operator.lower()
        assert "Nothing checks that this document is public" in offer["notice"]

        # 2. A paid request without an attestation is refused before settlement.
        founder = key(1)
        before = balance(chain.operator)
        refused = wire.post(
            "/v1/pools",
            json=body,
            headers={"PAYMENT-SIGNATURE": sign_fee(challenge, founder)},
        )
        assert refused.status_code == 400, refused.text

        # 3. An attestation signed by another wallet costs no fee and no gas.
        forged = wire.post(
            "/v1/pools",
            json=body,
            headers={
                "PAYMENT-SIGNATURE": sign_fee(challenge, founder),
                "X-SplitFill-Attestation": sign_attestation(
                    offer["attestation"], key(3)
                ),
            },
        )
        assert forged.status_code == 400, forged.text
        # The same, but claiming the payer's address: the bridge recovers the signer.
        impostor = wire.post(
            "/v1/pools",
            json=body,
            headers={
                "PAYMENT-SIGNATURE": sign_fee(challenge, founder),
                "X-SplitFill-Attestation": sign_attestation(
                    offer["attestation"], key(3), Account.from_key(founder).address
                ),
            },
        )
        assert impostor.status_code == 400, impostor.text
        assert "not signed by the payer" in impostor.json()["detail"]
        assert balance(chain.operator) == before and not registered()

        # 4. The founder signs both and pays. Registration is still confirming, and the
        # founder disappears: the gateway restarts, resumes the paid publish on its own.
        quoted = wire.post("/v1/pools", json=body)
        offer = quoted.json()
        challenge = json.loads(base64.b64decode(quoted.headers["PAYMENT-REQUIRED"]))
        headers = {
            "PAYMENT-SIGNATURE": sign_fee(challenge, founder),
            "X-SplitFill-Attestation": sign_attestation(offer["attestation"], founder),
        }
        confirming = wire.post("/v1/pools", json=body, headers=headers)
        assert confirming.status_code == 202, confirming.text
        assert confirming.json()["status"] == "confirming"
        assert balance(chain.operator) == before + FEE
        stop(process)
        process = gateway()
        deadline = time.monotonic() + 30
        while not (listed := wire.get("/v1/pools").json()["pools"]):
            assert time.monotonic() < deadline, "the paid publish was not resumed"
            time.sleep(0.5)
        founder_address = Account.from_key(founder).address
        assert [pool["pool_id"] for pool in listed] == [identity]
        assert listed[0]["epoch"] == 1
        label = listed[0]["published_by"]
        assert label["reviewed"] is False
        assert label["label"] == f"published by {founder_address.lower()}, unreviewed"
        assert label["source"] == "Bliss copy, test"
        assert registered()

        # The same signed request again gets the original 201 and receipt, not a second
        # charge, even though the background task finished it while nobody waited.
        again = wire.post("/v1/pools", json=body, headers=headers)
        assert again.status_code == 201, again.text
        replayed = json.loads(base64.b64decode(again.headers["PAYMENT-RESPONSE"]))
        assert replayed["transaction"] == again.json()["transactions"]["fee"]
        assert again.json()["pool"]["pool_id"] == identity
        assert balance(chain.operator) == before + FEE
        # Without the payment it is an ordinary lookup.
        assert wire.post("/v1/pools", json=body).json()["status"] == "exists"
        served = wire.get(f"/v1/pools/{identity}/document").json()
        assert served["document"] == document
        assert served["published_by"]["label"] == label["label"]

        # 5. The founder buys its own read as reader 1 at the full prefill price.
        policy = PaymentPolicy(
            chain_id=31337, asset=chain.token, recipient=chain.operator, max_amount=COST
        )

        def read(number: int, question: str):
            request = ReadRequest(
                pool_id=identity, model=model, question=question, max_tokens=8
            )
            return sdk.submit(sdk.sign(sdk.quote(request), policy, key(number)))

        first, first_receipt = read(1, "Who is speaking?")
        assert first["splitfill"]["reader_index"] == 1
        assert first["splitfill"]["prefix_paid"] == str(COST)

        # 6. A second agent tries to publish the same text: no fee, reader 2 at C/2.
        found = wire.post("/v1/pools", json={**body, "source": None})
        assert found.status_code == 200 and found.json()["next_reader"] == 2
        assert found.json()["prefix_price"] == str(COST // 2)
        budget = policy.model_copy(update={"max_amount": FEE + COST})
        before = balance(Account.from_key(key(2)).address)
        second = sdk.read_or_create(
            DOCUMENT, model, "When was it delivered?", budget, key(2), max_tokens=8
        )
        assert not second["published"] and second["publish_fee"] == 0
        assert second["read_paid"] == COST // 2
        assert before - balance(Account.from_key(key(2)).address) == COST // 2
        claimable = chain.call(
            chain.vault,
            "claimable(bytes32,uint256,address)(uint128)",
            identity,
            "1",
            founder_address,
        )
        assert int(claimable.split()[0]) == COST // 2

        # 7. The second agent asks about a new document with the SDK in one call:
        # lookup, publish fee, then the first read at the full price.
        assert sdk.find_pool(SECOND, model=model) is None
        before = balance(Account.from_key(key(2)).address)
        created = sdk.read_or_create(
            SECOND, model, "What does it define?", budget, key(2), max_tokens=8
        )
        assert created["published"] and created["publish_fee"] == FEE
        assert created["read_paid"] == COST and created["spent"] == FEE + COST
        assert created["splitfill"]["reader_index"] == 1
        assert before - balance(Account.from_key(key(2)).address) == FEE + COST
        assert sdk.find_pool(SECOND, model=model).pool_id == created["pool_id"]
        result = {"transactions": created["publish_transactions"]}
        gas = {
            step: int(
                json.loads(
                    run_cast(chain, "receipt", result["transactions"][step], "--json")
                )["gasUsed"],
                16,
            )
            for step in ("register", "epoch")
        }

        # 8. Limits: the cap of two user pools is reached.
        third = {"document": THIRD, "model": model}
        assert wire.post("/v1/pools", json=third).status_code == 409

        # 9. The operator unpublishes and blocks the first document from loopback.
        assert wire.delete(f"/v1/operator/pools/{identity}").status_code == 401
        removed = wire.delete(
            f"/v1/operator/pools/{identity}",
            params={"block": "true"},
            headers={"Authorization": f"Bearer {admin}"},
        )
        assert removed.status_code == 200, removed.text
        assert removed.json()["was_user_published"] is True
        remaining = [pool["pool_id"] for pool in wire.get("/v1/pools").json()["pools"]]
        assert identity not in remaining and len(remaining) == 1
        assert content in blocklist.read_text()
        assert wire.post("/v1/pools", json=body).status_code == 403

        # 10. A slot is free again, but the founder published within the hour.
        quoted = wire.post("/v1/pools", json=third)
        assert quoted.status_code == 402
        challenge = json.loads(base64.b64decode(quoted.headers["PAYMENT-REQUIRED"]))
        limited = wire.post(
            "/v1/pools",
            json=third,
            headers={
                "PAYMENT-SIGNATURE": sign_fee(challenge, founder),
                "X-SplitFill-Attestation": sign_attestation(
                    quoted.json()["attestation"], founder
                ),
            },
        )
        assert limited.status_code == 429, limited.text

        report = {
            "network": "Anvil",
            "pool": identity,
            "publish_fee": FEE,
            "fee_transaction": result["transactions"]["fee"],
            "resumed_after_restart": True,
            "register_gas": gas["register"],
            "start_epoch_gas": gas["epoch"],
            "founder_read": first_receipt.transaction,
            "founder_claimable_after_reader_2": COST // 2,
        }
        args.output.write_text(json.dumps(report, indent=2) + "\n")
        print(
            "Published for a fee (resumed after a restart), read as reader 1, rebated at "
            "reader 2, hit the cap and the wallet limit, then unpublished. "
            f"Registration gas: {gas['register']} + {gas['epoch']}",
            flush=True,
        )


def run_cast(chain: LocalChain, *arguments: str) -> str:
    return subprocess.run(
        ["cast", *arguments, "--rpc-url", chain.rpc],
        check=True,
        capture_output=True,
        text=True,
        timeout=60,
    ).stdout


if __name__ == "__main__":
    main()
