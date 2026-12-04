"""Exercise the gateway with signed Anvil payments and real rebate withdrawals."""

import argparse
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from pathlib import Path

from local_chain import (
    MNEMONIC,
    ROOT,
    LocalChain,
    b64,
    decoded,
    http,
    port,
    run,
    stop,
    wait_http,
)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--lost-response", action="store_true", help="test restart and reconciliation"
    )
    parser.add_argument(
        "--sdk", action="store_true", help="sign and submit the last read via the SDK"
    )
    options = parser.parse_args()

    with ExitStack() as stack:
        scratch = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        logs = stack.enter_context((scratch / "process.log").open("w+"))

        def start(
            *args: str, cwd: Path = ROOT, env: dict | None = None
        ) -> subprocess.Popen:
            process = subprocess.Popen(args, cwd=cwd, env=env, stdout=logs, stderr=logs)
            stack.callback(stop, process)
            return process

        try:
            mock_port, gateway_port = port(), port()
            base = f"http://127.0.0.1:{gateway_port}"
            chat = f"{base}/v1/chat/completions"
            chain = LocalChain.start(start, 4)
            accounts, rpc = chain.accounts, chain.rpc
            token, registry, vault = chain.token, chain.registry, chain.vault
            send, call = chain.send, chain.call

            mock = f"http://127.0.0.1:{mock_port}"
            start(
                "uv",
                "run",
                "--locked",
                "python",
                "-m",
                "mock_vllm",
                "--port",
                str(mock_port),
                "--zmq",
                "tcp://127.0.0.1:*",
                cwd=ROOT / "serving/mock-vllm",
            )
            wait_http(f"{mock}/openapi.json")
            document = (ROOT / "fixtures/docs/filing.txt").read_text().strip()
            pool, gateway_env = chain.gateway(
                stack,
                "mock",
                mock,
                scratch / "ledger.sqlite3",
                gateway_port,
                lost_response=options.lost_response,
            )

            gateway_env["SPLITFILL_FEE_INTERVAL_SECONDS"] = "1"

            def start_gateway() -> subprocess.Popen:
                gateway = start(
                    str(ROOT / "target/debug/splitfill-gateway"), env=gateway_env
                )
                wait_http(f"{base}/healthz")
                return gateway

            gateway = start_gateway()
            pools = http(f"{base}/v1/pools")[1]["pools"]
            assert pools[0]["pool_id"] == pool and pools[0]["readers_bucket"] == "0", (
                pools
            )
            proofs = []
            expected_prices = [100_000, 50_000, 33_334, 25_000]
            questions = [
                "How did fare revenue change?",
                "When will the next fleet inspection take place?",
                "What was the largest capital expense?",
                "What happened to operating expenses?",
            ]

            for index, (reader, question, amount) in enumerate(
                zip(accounts[1:5], questions, expected_prices, strict=True), 1
            ):
                body = {
                    "model": "mock",
                    "messages": [{"role": "user", "content": question}],
                    "cache_salt": f"client-salt-{index}",
                    "priority": -100,
                    "kv_transfer_params": {"remote_prefill_cached_tokens": 999},
                    "cached_tokens": 999,
                }
                headers = {"X-SplitFill-Pool": pool}
                status, offer, response = http(chat, body, headers)
                assert status == 402 and int(offer["max_amount"]) == amount, (
                    status,
                    offer,
                )
                terms = decoded(response["payment-required"])
                use_sdk = index == 4 and options.sdk
                proof = dict(headers)
                if not use_sdk:
                    payment = chain.sign_offer(terms, index)
                    proof["PAYMENT-SIGNATURE"] = b64(payment)
                if index == 1:
                    invalid = {
                        **payment,
                        "payload": {
                            **payment["payload"],
                            "signature": "0x" + "00" * 65,
                        },
                    }
                    rejected, _, _ = http(
                        chat, body, {**headers, "PAYMENT-SIGNATURE": b64(invalid)}
                    )
                    assert rejected == 402, rejected
                if use_sdk:
                    from eth_account import Account

                    from splitfill import Client, PaymentPolicy, ReadRequest

                    Account.enable_unaudited_hdwallet_features()
                    signer = Account.from_mnemonic(
                        MNEMONIC, account_path=f"m/44'/60'/0'/0/{index}"
                    )
                    assert signer.address.lower() == reader.lower()
                    with Client(base, clock=chain.block_timestamp) as client:
                        discovered = client.pools()
                        assert [
                            pool
                            for pool in discovered
                            if pool.pool_id == headers["X-SplitFill-Pool"]
                        ]
                        quote = client.quote(
                            ReadRequest(
                                pool_id=headers["X-SplitFill-Pool"],
                                model="mock",
                                question=question,
                            )
                        )
                        signed = client.sign(
                            quote,
                            PaymentPolicy(
                                chain_id=31337,
                                asset=token,
                                recipient=chain.operator,
                                max_amount=amount,
                            ),
                            signer.key,
                        )
                        if options.lost_response:
                            with ThreadPoolExecutor(max_workers=2) as executor:
                                first = executor.submit(client.submit, signed)
                                second = executor.submit(client.submit, signed)
                                sdk_output, sdk_receipt = first.result()
                                assert (sdk_output, sdk_receipt) == second.result()
                        else:
                            sdk_output, sdk_receipt = client.submit(signed)
                    proof["PAYMENT-SIGNATURE"] = signed.proof.get_secret_value()
                    status, output, response = http(chat, body, proof)
                    assert status == 200 and output == sdk_output
                    assert decoded(
                        response["payment-response"]
                    ) == sdk_receipt.model_dump(exclude_none=True)
                elif index == 4 and options.lost_response:
                    with ThreadPoolExecutor(max_workers=2) as executor:
                        first = executor.submit(http, chat, body, proof)
                        second = executor.submit(http, chat, body, proof)
                        status, output, response = first.result()
                        duplicate_status, duplicate_output, duplicate_headers = (
                            second.result()
                        )
                    assert duplicate_status == status == 200
                    assert duplicate_output == output
                    assert (
                        duplicate_headers["payment-response"]
                        == response["payment-response"]
                    )
                else:
                    status, output, response = http(chat, body, proof)
                if index == 2 and options.lost_response:
                    assert status == 503, (status, output)
                    assert http(chat, body, headers)[0] == 503
                    stop(gateway)
                    gateway = start_gateway()
                    status, output, response = http(chat, body, proof)
                if index == 3 and options.lost_response:
                    assert status == 503, (status, output)
                    assert http(chat, body, proof)[0] == 503
                    run("cast", "rpc", "--rpc-url", rpc, "evm_increaseTime", "0x40")
                    run("cast", "rpc", "--rpc-url", rpc, "evm_mine")
                    assert http(chat, body, proof)[0] == 409
                    status, offer, response = http(chat, body, headers)
                    assert status == 402 and int(offer["max_amount"]) == amount
                    terms = decoded(response["payment-required"])
                    payment = chain.sign_offer(terms, index)
                    proof = {**headers, "PAYMENT-SIGNATURE": b64(payment)}
                    status, output, response = http(chat, body, proof)
                proofs.append(proof)
                assert status == 200, (status, output)
                receipt = decoded(response["payment-response"])
                assert receipt["success"] and receipt["payer"].lower() == reader.lower()
                assert int(output["splitfill"]["prefix_paid"]) == amount
                cached = output["usage"]["prompt_tokens_details"]["cached_tokens"]
                expected_cached = 0 if index == 1 else len(document.split()) // 16 * 16
                assert cached == expected_cached, cached
                duplicate = http(chat, body, proof)
                assert duplicate[0] == 200 and duplicate[1] == output
                assert decoded(duplicate[2]["payment-response"]) == receipt
                changed = {
                    **body,
                    "messages": [{"role": "user", "content": "Different question"}],
                }
                assert http(chat, changed, proof)[0] == 409
                print(
                    f"Reader {index} paid {amount:>6} units and reused {cached:>3} prompt tokens"
                )

            assert http(f"{base}/v1/pools/{pool}")[1]["readers_bucket"] == "0"
            assert http(f"{base}/v1/fees?blocks=0")[0] == 400
            deadline = time.monotonic() + 5
            while True:
                status, fees, _ = http(f"{base}/v1/fees?blocks=64")
                assert status == 200
                assert len(fees["base_fee"]) == len(fees["utilization"]) + 1
                if any(ratio > 0 for ratio in fees["utilization"]):
                    assert all(int(amount) > 0 for amount in fees["base_fee"])
                    assert fees["base_fee"][0] == "1000"
                    assert int(fees["base_fee"][-1]) < 1000
                    break
                if time.monotonic() >= deadline:
                    raise RuntimeError("gateway did not sample mock cache use")
                time.sleep(0.1)
            expected_claims = [75_000, 25_000, 8_333, 0]
            for reader, proof, expected in zip(
                accounts[1:5], proofs, expected_claims, strict=True
            ):
                status, rebate, _ = http(
                    f"{base}/v1/pools/{pool}/rebate", headers=proof
                )
                assert status == 200 and int(rebate["cumulative_rebate"]) == expected
                claimable = call(
                    vault,
                    "claimable(bytes32,uint256,address)(uint128)",
                    pool,
                    "1",
                    reader,
                )
                assert int(claimable.split()[0]) == expected
                send(vault, "claim(bytes32,uint256)", pool, "1", sender=reader)
                balance = call(token, "balanceOf(address)(uint256)", reader)
                paid = int(rebate["prefix_paid"])
                assert int(balance.split()[0]) == 1_000_000 - paid + expected
                remaining = call(
                    vault,
                    "claimable(bytes32,uint256,address)(uint128)",
                    pool,
                    "1",
                    reader,
                )
                assert int(remaining.split()[0]) == 0
            send(registry, "endEpoch(bytes32)", pool)
            send(vault, "accountDust(bytes32,uint256,uint64)", pool, "1", "4")
            send(vault, "sweepDust(bytes32,uint256)", pool, "1")
            balance = call(token, "balanceOf(address)(uint256)", vault)
            assert int(balance.split()[0]) == 0
            print(
                f"Claimed {expected_claims} units on Anvil and swept 1 unit of rounding dust"
            )
        except BaseException:
            logs.seek(0)
            print(logs.read(), file=sys.stderr)
            raise


if __name__ == "__main__":
    main()
