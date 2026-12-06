"""Verify live catalog updates, epoch-bound payments, and receipt replay on Anvil."""

import argparse
import json
import os
import secrets
import subprocess
import sys
import tempfile
import time
from contextlib import ExitStack
from pathlib import Path

import httpx
from splitfill import Client, PaymentPolicy, ReadRequest, canonical_document, pool_id
from eth_account import Account
from eth_hash.auto import keccak

from local_chain import COST, MNEMONIC, ROOT, LocalChain, port, stop, wait_http
from serving.local_facilitator import LocalFacilitator
from facilitated_demo import serve

DOCUMENTS = tuple(
    (ROOT / "fixtures/docs" / f"market-{name}.txt").read_text()
    for name in ("alder", "vale")
)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--url", help="Real vLLM base URL")
    parser.add_argument("--events", help="KV event publisher endpoint")
    parser.add_argument("--model", default="splitfill-a")
    parser.add_argument(
        "--force-eviction",
        action="store_true",
        help="Drive cache eviction on a dedicated vLLM engine",
    )
    args = parser.parse_args()
    if bool(args.url) != bool(args.events):
        parser.error("provide both --url and --events for real vLLM")
    if args.force_eviction and not args.url:
        parser.error("--force-eviction requires a dedicated real vLLM engine")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    Account.enable_unaudited_hdwallet_features()

    with ExitStack() as stack:
        scratch = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        log = stack.enter_context(args.output.with_suffix(".log").open("w"))
        model = args.model if args.url else "mock"

        def start(*command: str, cwd: Path = ROOT, env: dict | None = None):
            process = subprocess.Popen(
                command, cwd=cwd, env=env, stdout=log, stderr=log
            )
            stack.callback(stop, process)
            return process

        upstream, endpoint = args.url, args.events
        if upstream is None:
            http_port, kv_port = port(), port()
            upstream, endpoint = (
                f"http://127.0.0.1:{http_port}",
                f"tcp://127.0.0.1:{kv_port}",
            )
            start(
                str(ROOT / "serving/mock-vllm/.venv/bin/python"),
                "-m",
                "mock_vllm",
                "--port",
                str(http_port),
                "--zmq",
                endpoint,
                cwd=ROOT / "serving/mock-vllm",
            )
            wait_http(upstream + "/metrics")

        chain = LocalChain.start(start, 3)
        facilitator = serve(
            stack,
            LocalFacilitator(
                chain.rpc,
                chain.operator,
                chain.token,
                chain.vault,
                None,
                COST,
            ).server(),
        )
        address = port()
        base = f"http://127.0.0.1:{address}"
        catalog = scratch / "market"
        admin = secrets.token_hex(32)
        env = {
            **os.environ,
            "VLLM_URL": upstream,
            "VLLM_KV_EVENTS": endpoint,
            "SPLITFILL_BIND": f"127.0.0.1:{address}",
            "SPLITFILL_PUBLIC_URL": base,
            "SPLITFILL_MARKET_CATALOG": str(catalog),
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
            "SPLITFILL_SETTLEMENT_MODE": "atomic",
            "SPLITFILL_FEE_INTERVAL_SECONDS": "1",
            "SPLITFILL_FEE_INITIAL": "100",
            "SPLITFILL_RENT_INITIAL_BALANCE": "600",
            "SPLITFILL_DISCOVERY_DELAY_SECONDS": "0",
        }

        def gateway():
            process = start(str(ROOT / "target/debug/splitfill-gateway"), env=env)
            wait_http(base + "/healthz")
            return process

        process = gateway()
        sdk = stack.enter_context(Client(base))
        wire = stack.enter_context(httpx.Client(base_url=base, timeout=30))
        policy = PaymentPolicy(
            chain_id=31337, asset=chain.token, recipient=chain.operator, max_amount=COST
        )

        def publish(document, epoch):
            result = wire.post(
                "/v1/operator/pools",
                json={"model": model, "document": document, "epoch": epoch},
                headers={"Authorization": f"Bearer {admin}"},
            )
            result.raise_for_status()
            return result.json()

        assert wire.get("/v1/operator/status").status_code == 401
        operator_status = wire.get(
            "/v1/operator/status", headers={"Authorization": f"Bearer {admin}"}
        )
        assert operator_status.json() == {"pending": 0, "oldest_pending_seconds": 0}
        assert sdk.pools() == []
        published = []
        for document in DOCUMENTS:
            document = canonical_document(document)
            identity = pool_id(model, document)
            content = "0x" + keccak(document.encode()).hex()
            assert (
                wire.post(
                    "/v1/operator/pools",
                    json={"model": model, "document": document, "epoch": 1},
                ).status_code
                == 401
            )
            chain.send(
                chain.registry,
                "register(bytes32,bytes32,string,string)",
                identity,
                content,
                "data:text/plain," + document,
                model,
            )
            chain.send(chain.registry, "startEpoch(bytes32)", identity)
            assert publish(document, 1)["pool_id"] == identity
            served = wire.get(f"/v1/pools/{identity}/document").json()
            assert served["document"] == document
            assert served["content_hash"] == content
            assert served["model"] == model
            assert [
                pool.pool_id for pool in sdk.pools(model=model, content_hash=content)
            ] == [identity]
            published.append(identity)
        assert len(sdk.pools()) == 2

        def sign(number, identity, question):
            key = Account.from_mnemonic(
                MNEMONIC, account_path=f"m/44'/60'/0'/0/{number}"
            )
            request = ReadRequest(
                pool_id=identity, model=model, question=question, max_tokens=8
            )
            quote = sdk.quote(request)
            assert quote.comparison["standalone_prefix_price"] == str(COST)
            assert quote.comparison["quote_expires_at"] > int(time.time())
            return sdk.sign(quote, policy, key.key)

        standalone_started = time.monotonic()
        standalone = httpx.post(
            upstream + "/v1/chat/completions",
            json={
                "model": model,
                "cache_salt": secrets.token_hex(32),
                "max_tokens": 8,
                "messages": [
                    {"role": "system", "content": canonical_document(DOCUMENTS[0])},
                    {"role": "user", "content": "What changed in ridership?"},
                ],
            },
            timeout=30,
            trust_env=False,
        )
        standalone.raise_for_status()
        standalone_ms = (time.monotonic() - standalone_started) * 1000
        standalone_cached = standalone.json()["usage"]["prompt_tokens_details"][
            "cached_tokens"
        ]
        assert standalone_cached == 0
        first = sign(1, published[0], "What changed in ridership?")
        second_question = "Which route did the county add?"
        started = time.monotonic()
        first_output, first_receipt = sdk.submit(first)
        first_ms = (time.monotonic() - started) * 1000
        second = sign(2, published[0], second_question)
        assert second.amount == COST // 2
        started = time.monotonic()
        second_output, second_receipt = sdk.submit(second)
        second_ms = (time.monotonic() - started) * 1000
        assert second_output["usage"]["prompt_tokens_details"]["cached_tokens"] > 0
        stale = sign(3, published[0], "What period does the report cover?")
        if args.force_eviction:
            pool_url = f"/v1/pools/{published[0]}"
            deadline = time.monotonic() + 30
            while wire.get(pool_url).json().get("rent_balance") != "0":
                if time.monotonic() >= deadline:
                    raise RuntimeError("rent did not drain before cache pressure")
                time.sleep(0.15)
            assert wire.get(pool_url).json().get("cache_status") == "resident"
            for _ in range(12):
                pressure = httpx.post(
                    upstream + "/v1/chat/completions",
                    json={
                        "model": model,
                        "cache_salt": secrets.token_hex(32),
                        "max_tokens": 1,
                        "messages": [
                            {
                                "role": "system",
                                "content": " ".join([DOCUMENTS[1]] * 12),
                            },
                            {"role": "user", "content": "State the change in use."},
                        ],
                    },
                    timeout=30,
                    trust_env=False,
                )
                pressure.raise_for_status()
                if wire.get(pool_url).json().get("cache_status") == "cold":
                    break
            else:
                raise RuntimeError("cache pressure did not evict the old prefix")
        operator = Account.from_mnemonic(MNEMONIC)
        keystore = scratch / "operator.json"
        password = scratch / "operator.password"
        document_file = scratch / "document.txt"
        keystore.write_text(
            json.dumps(
                Account.encrypt(
                    operator.key, "anvil-test", kdf="pbkdf2", iterations=1024
                )
            )
        )
        password.write_text("anvil-test\n")
        document_file.write_text(DOCUMENTS[0])
        rollover = subprocess.run(
            [
                sys.executable,
                "-m",
                "serving.market_operator",
                model,
                str(document_file),
                "--rollover",
                "1",
                "--watch",
            ],
            env={
                **env,
                "SPLITFILL_OPERATOR_GATEWAY": base,
                "SPLITFILL_OPERATOR_KEYSTORE": str(keystore),
                "SPLITFILL_OPERATOR_PASSWORD_FILE": str(password),
            },
            cwd=ROOT,
            text=True,
            capture_output=True,
            timeout=45,
            check=False,
        )
        if rollover.returncode:
            raise RuntimeError(rollover.stderr or rollover.stdout)
        assert wire.get(f"/v1/pools/{published[0]}").json()["epoch"] == 2

        def request(read, proof=None):
            return wire.post(
                "/v1/chat/completions",
                json=read.request.body(),
                headers={
                    "X-SplitFill-Pool": read.request.pool_id,
                    "PAYMENT-SIGNATURE": proof or read.proof.get_secret_value(),
                },
            )

        assert request(stale).status_code == 410
        stop(process)
        process = gateway()
        assert sdk.submit(first)[1] == first_receipt
        assert sdk.submit(second)[1] == second_receipt
        assert len(sdk.pools()) == 2
        new = sign(3, published[0], stale.request.question)
        output, receipt = sdk.submit(new)
        assert output["splitfill"]["epoch"] == 2
        assert output["usage"]["prompt_tokens_details"]["cached_tokens"] == 0
        assert new.amount == COST
        before = chain.call(
            chain.vault,
            "claimable(bytes32,uint256,address)(uint128)",
            published[0],
            "1",
            chain.accounts[1],
        )
        assert int(before.split()[0]) == COST // 2
        claim = chain.send(
            chain.vault,
            "claim(bytes32,uint256)",
            published[0],
            "1",
            sender=chain.accounts[1],
        )
        # The operator's library: one spec becomes labelled section pools.
        specs = scratch / "EIPs" / "EIPS"
        specs.mkdir(parents=True)
        (specs / "eip-9999.md").write_text(
            "---\neip: 9999\ntitle: Example Upgrade\nstatus: Review\n---\n\n"
            "## Abstract\n\n"
            + "A short public summary of the upgrade, written for readers. " * 4
            + "\n\n## Specification\n\n"
            + "The rules in full: what clients must check and in which order. " * 4
            + "\n\n"
            "## Copyright\n\nCopyright and related rights waived via CC0.\n"
        )
        shelved = subprocess.run(
            [
                sys.executable,
                "-m",
                "serving.eip_library",
                "--eips",
                str(scratch / "EIPs"),
                "--numbers",
                "9999",
                "--model",
                model,
                "--publish",
            ],
            env={
                **env,
                "SPLITFILL_OPERATOR_GATEWAY": base,
                "SPLITFILL_OPERATOR_KEYSTORE": str(keystore),
                "SPLITFILL_OPERATOR_PASSWORD_FILE": str(password),
            },
            cwd=ROOT,
            text=True,
            capture_output=True,
            timeout=60,
            check=False,
        )
        if shelved.returncode:
            raise RuntimeError(shelved.stderr or shelved.stdout)
        # The operator tool also prints each transaction hash on its own line.
        shelf = [
            json.loads(line)
            for line in shelved.stdout.splitlines()
            if line.startswith("{")
        ]
        assert [item["section"] for item in shelf] == ["Abstract", "Specification"]

        def library_views():
            return [
                wire.get(f"/v1/pools/{item['pool_id']}").json()["library"]
                for item in shelf
            ]

        views = library_views()
        assert [view["id"] for view in views] == ["EIP-9999", "EIP-9999"]
        assert all(view["reviewed"] is True for view in views)
        assert views[0]["source"] == "https://eips.ethereum.org/EIPS/eip-9999"
        served = wire.get(f"/v1/pools/{shelf[1]['pool_id']}/document").json()
        assert served["library"]["slug"] == "specification"
        assert served["document"].startswith("EIP-9999: Example Upgrade\n")
        # Lookup by spec number and section, filtered by the gateway.
        listed = wire.get("/v1/pools", params={"eip": 9999}).json()["pools"]
        assert sorted(pool["pool_id"] for pool in listed) == sorted(
            item["pool_id"] for item in shelf
        )
        assert wire.get("/v1/pools", params={"eip": 1}).json()["pools"] == []
        assert [pool.library.slug for pool in sdk.sections(9999)] == [
            "abstract",
            "specification",
        ]
        assert [pool.pool_id for pool in sdk.find_section(9999, "spec")] == [
            shelf[1]["pool_id"]
        ]
        # A paid read of a library section cites its source and checks quotes.
        reader = Account.from_mnemonic(MNEMONIC, account_path="m/44'/60'/0'/0/2")
        cited_request = ReadRequest(
            pool_id=shelf[1]["pool_id"],
            model=model,
            question="What must clients check?",
            max_tokens=8,
            cite=True,
        )
        cited_read = sdk.sign(sdk.quote(cited_request), policy, reader.key)
        cited_output, _ = sdk.submit(cited_read)
        citation = cited_output["splitfill"]["citation"]
        assert citation["pool_id"] == shelf[1]["pool_id"]
        assert citation["content_hash"] == served["content_hash"]
        assert citation["library"] == "EIP-9999"
        assert citation["section"] == "Specification"
        assert citation["source"] == "https://eips.ethereum.org/EIPS/eip-9999"
        assert citation["document"] == f"/v1/pools/{shelf[1]['pool_id']}/document"
        # The simulator quotes one real line of the text and one invented line.
        quotes = cited_output["splitfill"]["quotes"]
        assert [quote["found"] for quote in quotes] == [True, False], quotes
        assert quotes[0]["text"] == "EIP-9999: Example Upgrade"
        assert cited_output["splitfill"]["quotes_verified"] is False
        stop(process)
        process = gateway()
        assert library_views() == views
        # The stored answer, citation included, survives the restart.
        assert sdk.submit(cited_read)[0]["splitfill"] == cited_output["splitfill"]
        report = {
            "network": "Anvil",
            "inference": "real vLLM" if args.url else "mock-vLLM",
            "pools": published,
            "first_epoch": [first_receipt.transaction, second_receipt.transaction],
            "second_epoch": receipt.transaction,
            "claim": claim["transactionHash"],
            "claimable_amount": COST // 2,
            "stale_quote_status": 410,
            "receipts_survived_restart": True,
            "library_pools": [item["pool_id"] for item in shelf],
            "cited_answer": cited_output["splitfill"]["citation"],
            "engine_eviction_observed": args.force_eviction,
            "first_submit_ms": first_ms,
            "second_submit_ms": second_ms,
            "first_inference_ms": first_output["splitfill"]["inference_ms"],
            "second_inference_ms": second_output["splitfill"]["inference_ms"],
            "standalone_completion_ms": standalone_ms,
            "standalone_cached_tokens": standalone_cached,
            "first_cached_tokens": first_output["usage"]["prompt_tokens_details"][
                "cached_tokens"
            ],
            "second_cached_tokens": second_output["usage"]["prompt_tokens_details"][
                "cached_tokens"
            ],
        }
        args.output.write_text(json.dumps(report, indent=2) + "\n")
        print(
            "Two live-listed pools, first-epoch rebate, and cold epoch rollover verified",
            flush=True,
        )


if __name__ == "__main__":
    main()
