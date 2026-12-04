"""Run the split facilitator/vault path on a disposable Anvil chain."""

import argparse
import json
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx
from splitfill import (
    Client,
    PaymentPolicy,
    PendingOperation,
    ReadRequest,
    SettlementUnknown,
)
from eth_account import Account

from local_chain import (
    COST,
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
from serving.market_snapshot import copy_database
from serving.facilitated_settlement import (
    Settings,
    Settlement,
    Unavailable,
    matches_payment_receipt,
)

TRANSFER = "transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)"


def serve(stack: ExitStack, server: ThreadingHTTPServer) -> str:
    stack.callback(server.server_close)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    stack.callback(server.shutdown)
    return f"http://127.0.0.1:{server.server_port}"


def provider(
    chain: LocalChain, submitted: list[dict], *, inject_failures: bool = True
) -> ThreadingHTTPServer:
    class Facilitator(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            authorization = request["paymentPayload"]["payload"]["authorization"]
            payer = authorization["from"]
            signature = request["paymentPayload"]["payload"]["signature"]
            args = [
                authorization["from"],
                authorization["to"],
                authorization["value"],
                authorization["validAfter"],
                authorization["validBefore"],
                authorization["nonce"],
                str(int(signature[-2:], 16)),
                signature[:66],
                "0x" + signature[66:130],
            ]
            if self.path == "/verify":
                run(
                    "cast",
                    "call",
                    chain.token,
                    TRANSFER,
                    *args,
                    "--from",
                    chain.accounts[2],
                    "--rpc-url",
                    chain.rpc,
                )
                output = {"isValid": True, "payer": payer}
            else:
                if inject_failures and len(submitted) == 1:
                    # The provider loses its connection before broadcasting the first quote for read 2.
                    submitted.append({})
                    self.send_error(503)
                    return
                receipt = chain.send(
                    chain.token, TRANSFER, *args, sender=chain.accounts[2]
                )
                submitted.append(receipt)
                if inject_failures and len(submitted) == 1:
                    # The first transfer is mined but its response is lost.
                    self.send_error(503)
                    return
                output = {
                    "success": True,
                    "payer": payer,
                    "transaction": receipt["transactionHash"],
                    "network": "eip155:31337",
                }
            payload = json.dumps(output).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *_args: object) -> None:
            pass

    return ThreadingHTTPServer(("127.0.0.1", 0), Facilitator)


class BaseCompatibleSettlement(Settlement):
    def rpc(self, method: str, params: list):
        if method == "eth_getLogs":
            window = params[0]
            first = int(window["fromBlock"], 16)
            last = int(window["toBlock"], 16)
            assert last - first + 1 <= 200, "Base Sepolia rejects this log range"
        return super().rpc(method, params)


class StopBeforeAnchor(BaseCompatibleSettlement):
    def prepare_anchor(self, payment, external_tx: str) -> None:
        raise Unavailable("simulated restart after the external transfer")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--async-read", action="store_true")
    args = parser.parse_args()
    with ExitStack() as stack:
        scratch = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        log = stack.enter_context((scratch / "process.log").open("w+"))

        def start(*args: str, cwd: Path = ROOT, env: dict | None = None):
            process = subprocess.Popen(args, cwd=cwd, env=env, stdout=log, stderr=log)
            stack.callback(stop, process)
            return process

        try:
            chain = LocalChain.start(start, 2)
            submitted = []
            facilitator_url = serve(stack, provider(chain, submitted))
            mock_port = port()
            upstream = f"http://127.0.0.1:{mock_port}"
            python = ROOT / "serving/mock-vllm/.venv/bin/python"
            start(
                str(python),
                "-m",
                "mock_vllm",
                "--port",
                str(mock_port),
                "--zmq",
                "tcp://127.0.0.1:*",
                cwd=ROOT / "serving/mock-vllm",
            )
            wait_http(upstream + "/openapi.json")
            pool, _ = chain.pool_metadata("mock")
            Account.enable_unaudited_hdwallet_features()
            key = Account.from_mnemonic(MNEMONIC)
            assert key.address.lower() == chain.operator.lower()
            settings = Settings(
                chain.rpc, facilitator_url, 31337, chain.token, chain.vault, pool, COST
            )
            relay_port = port()
            settlement_db = scratch / "settlement.sqlite3"

            def relay(kind: type[Settlement]) -> tuple[Settlement, ThreadingHTTPServer]:
                bridge = kind(settings, key, settlement_db)
                stack.callback(bridge.close)
                server = bridge.server(relay_port)
                serve(stack, server)
                return bridge, server

            _, server = relay(StopBeforeAnchor)
            gateway_port = port()
            base = f"http://127.0.0.1:{gateway_port}"
            pool, env = chain.gateway(
                stack,
                "mock",
                upstream,
                scratch / "gateway.sqlite3",
                gateway_port,
                facilitator_url=f"http://127.0.0.1:{relay_port}",
            )
            env["SPLITFILL_SETTLEMENT_MODE"] = "facilitated"

            def gateway():
                process = start(str(ROOT / "target/debug/splitfill-gateway"), env=env)
                wait_http(base + "/healthz")
                return process

            process = gateway()
            chat = base + "/v1/chat/completions"
            heads = {"X-SplitFill-Pool": pool}

            def signed(index: int, body: dict) -> tuple[dict, dict]:
                status, _, headers = http(chat, body, heads)
                assert status == 402
                proof = chain.sign_offer(decoded(headers["payment-required"]), index)
                return proof, {**heads, "PAYMENT-SIGNATURE": b64(proof)}

            first = {
                "model": "mock",
                "messages": [{"role": "user", "content": "What changed?"}],
            }
            if args.async_read:
                buyer = Account.from_mnemonic(MNEMONIC, account_path="m/44'/60'/0'/0/1")
                policy = PaymentPolicy(
                    chain_id=31337,
                    asset=chain.token,
                    recipient=chain.operator,
                    max_amount=COST,
                )
                request = ReadRequest(
                    pool_id=pool, model="mock", question="What changed?"
                )
                with Client(base) as buyer_client:
                    retained = buyer_client.sign(
                        buyer_client.quote(request), policy, buyer.key
                    )

                def lose_response(request: httpx.Request) -> httpx.Response:
                    with httpx.Client() as transport:
                        response = transport.send(request)
                        assert response.status_code == 202
                    raise httpx.ReadError("lost the accepted response", request=request)

                with Client(
                    base, transport=httpx.MockTransport(lose_response)
                ) as buyer_client:
                    try:
                        buyer_client.start(retained)
                    except SettlementUnknown:
                        pass
                    else:
                        raise AssertionError(
                            "simulated response loss did not reach the buyer"
                        )
                proof = {
                    **heads,
                    "PAYMENT-SIGNATURE": retained.proof.get_secret_value(),
                }
                auth = decoded(proof["PAYMENT-SIGNATURE"])
                end = time.monotonic() + 15
                while not submitted and time.monotonic() < end:
                    time.sleep(0.1)
            else:
                auth, proof = signed(1, first)
                assert http(chat, first, proof)[0] == 503
            assert len(submitted) == 1
            assert http(chat, first, heads)[0] == 503
            assert matches_payment_receipt(
                submitted[0],
                chain.token,
                chain.operator,
                chain.accounts[1],
                auth["payload"]["authorization"]["nonce"],
                COST,
            )
            assert not matches_payment_receipt(
                submitted[0],
                chain.token,
                chain.operator,
                chain.accounts[1],
                auth["payload"]["authorization"]["nonce"],
                COST + 1,
            )
            stop(process)
            server.shutdown()
            server.server_close()
            if args.async_read:
                original_gateway = Path(env["SPLITFILL_DATABASE"])
                restored_gateway = scratch / "restored-gateway.sqlite3"
                restored_bridge = scratch / "restored-bridge.sqlite3"
                copy_database(original_gateway, restored_gateway)
                copy_database(settlement_db, restored_bridge)
                env["SPLITFILL_DATABASE"] = str(restored_gateway)
                settlement_db = restored_bridge
            run("cast", "rpc", "--rpc-url", chain.rpc, "anvil_mine", "0x100")
            relay(BaseCompatibleSettlement)
            gateway()
            if args.async_read:
                with Client(base) as buyer_client:
                    original = buyer_client.start(retained)
                    end = time.monotonic() + 15
                    if isinstance(original, PendingOperation):
                        assert http(base + original.status_url)[0] == 404
                    while (
                        isinstance(original, PendingOperation)
                        and time.monotonic() < end
                    ):
                        time.sleep(0.2)
                        original = buyer_client.resume(retained, original)
                    assert not isinstance(original, PendingOperation)
                    _, receipt_model = original
                    receipt = receipt_model.model_dump()
                print(
                    "SDK recovered a lost 202 after restart and observed the same payment",
                    flush=True,
                )
            else:
                status, answer, headers = http(chat, first, proof)
                assert status == 200, answer
                receipt = decoded(headers["payment-response"])
            assert receipt["transaction"] == submitted[0]["transactionHash"]
            assert receipt["vaultTransaction"] != receipt["transaction"]
            assert len(submitted) == 1
            assert decoded(http(chat, first, proof)[2]["payment-response"]) == receipt

            second = {
                "model": "mock",
                "messages": [
                    {"role": "user", "content": "What did management expect?"}
                ],
            }
            _, proof = signed(2, second)
            if args.async_read:
                status, pending, _ = http(
                    chat, second, {**proof, "Prefer": "respond-async"}
                )
                assert status == 202
                pending_url = base + pending["status_url"]
                deadline = time.monotonic() + 15
                while len(submitted) < 2 and time.monotonic() < deadline:
                    time.sleep(0.1)
            else:
                assert http(chat, second, proof)[0] == 503
                assert http(chat, second, proof)[0] == 503
            assert len(submitted) == 2 and not submitted[1]
            run("cast", "rpc", "--rpc-url", chain.rpc, "evm_increaseTime", "0x40")
            run("cast", "rpc", "--rpc-url", chain.rpc, "evm_mine")
            if args.async_read:
                deadline = time.monotonic() + 15
                while (
                    status := http(pending_url, headers=proof)[0]
                ) == 202 and time.monotonic() < deadline:
                    time.sleep(0.2)
                assert status == 409
                with sqlite3.connect(env["SPLITFILL_DATABASE"]) as db:
                    assert db.execute(
                        "SELECT count(*) FROM async_reads WHERE payload IS NOT NULL"
                    ).fetchone() == (0,)
            assert http(chat, second, proof)[0] == 409
            _, proof = signed(2, second)
            status, answer, _ = http(chat, second, proof)
            assert status == 200, answer
            assert len(submitted) == 3
            balance = chain.call(
                chain.token, "balanceOf(address)(uint256)", chain.vault
            )
            assert int(balance.split()[0]) == COST // 2
            chain.send(
                chain.vault,
                "claim(bytes32,uint256)",
                pool,
                "1",
                sender=chain.accounts[1],
            )
            balance = chain.call(
                chain.token, "balanceOf(address)(uint256)", chain.vault
            )
            assert int(balance.split()[0]) == 0
            print(
                "Facilitated Anvil flow passed: restart, expired unpaid quote, two transfers, two anchors, one rebate"
            )
        except BaseException:
            log.seek(0)
            print(log.read(), file=sys.stderr)
            raise


if __name__ == "__main__":
    main()
