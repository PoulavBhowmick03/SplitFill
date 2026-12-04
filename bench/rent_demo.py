"""Verify cache rent exhaustion and receipt replay against one real vLLM engine."""

import argparse
import json
import os
import subprocess
import tempfile
import time
from contextlib import ExitStack
from pathlib import Path

from local_chain import ROOT, LocalChain, b64, decoded, http, port, run, stop, wait_http
from rent_checkpoint import read_checkpoint


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True)
    parser.add_argument("--events", required=True)
    parser.add_argument("--model", default="splitfill-a")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with ExitStack() as resources:
        scratch = Path(resources.enter_context(tempfile.TemporaryDirectory()))
        log = resources.enter_context(args.output.with_suffix(".log").open("w"))

        def start(*command: str, cwd: Path = ROOT, env: dict | None = None):
            proc = subprocess.Popen(command, cwd=cwd, env=env, stdout=log, stderr=log)
            resources.callback(stop, proc)
            return proc

        chain = LocalChain.start(start, 1)
        gateway_port = port()
        database = scratch / "gateway.sqlite3"
        pool, env = chain.gateway(
            resources, args.model, args.url, database, gateway_port
        )
        env.update(
            VLLM_KV_EVENTS=args.events,
            VLLM_KV_TOPIC="kv",
            SPLITFILL_RENT_INITIAL_BALANCE="100",
            SPLITFILL_FEE_INITIAL="100",
            SPLITFILL_FEE_INTERVAL_SECONDS="1",
            SPLITFILL_DISCOVERY_DELAY_SECONDS="0",
        )
        base = f"http://127.0.0.1:{gateway_port}"

        def gateway():
            proc = start(str(ROOT / "target/debug/splitfill-gateway"), env=env)
            wait_http(base + "/healthz")
            return proc

        proc = gateway()
        detail = f"{base}/v1/pools/{pool}"
        chat = base + "/v1/chat/completions"
        body = {
            "model": args.model,
            "messages": [{"role": "user", "content": "What changed in revenue?"}],
            "max_tokens": 8,
        }
        heads = {"X-SplitFill-Pool": pool}
        assert http(detail)[1]["rent_balance"] == "100"
        status, _, headers = http(chat, body, heads)
        assert status == 402
        payment = chain.sign_offer(decoded(headers["payment-required"]), 1)
        proof = {**heads, "PAYMENT-SIGNATURE": b64(payment)}
        status, output, headers = http(chat, body, proof)
        assert status == 200, output
        receipt = decoded(headers["payment-response"])

        deadline = time.monotonic() + 10
        while http(detail)[1]["rent_balance"] != "0":
            if time.monotonic() >= deadline:
                raise RuntimeError("resident blocks did not consume their rent credits")
            time.sleep(0.1)
        rejected, reason, _ = http(chat, body, heads)
        assert rejected == 410 and reason["error"] == "pool rent balance exhausted"
        checkpoint = read_checkpoint(database)
        assert (
            checkpoint["SPLITFILL_POOL_ID"] == pool
            and checkpoint["SPLITFILL_RENT_REMAINING"] == "0"
        )
        run(
            "forge",
            "script",
            "script/CheckpointRent.s.sol:CheckpointSplitFillRent",
            "--rpc-url",
            chain.rpc,
            "--sender",
            chain.operator,
            "--unlocked",
            "--broadcast",
            cwd=ROOT / "contracts",
            env={
                **os.environ,
                **checkpoint,
                "SPLITFILL_REGISTRY": chain.registry,
                "SPLITFILL_OPERATOR_ADDRESS": chain.operator,
                "FOUNDRY_BROADCAST": str(scratch / "broadcast"),
            },
        )
        active = chain.call(
            chain.registry, "isActive(bytes32,uint256)(bool)", pool, "1"
        )
        assert active == "false"
        stop(proc)
        gateway()
        assert http(detail)[1]["rent_balance"] == "0"
        assert http(chat, body, heads)[0] == 410
        replay, replay_output, headers = http(chat, body, proof)
        assert replay == 200 and replay_output == output
        assert decoded(headers["payment-response"]) == receipt
        fees = http(base + "/v1/fees?blocks=8")[1]
        args.output.write_text(
            json.dumps(
                {
                    "initial_rent_balance": "100",
                    "final_rent_balance": "0",
                    "onchain_checkpoint_step": checkpoint["SPLITFILL_RENT_STEP"],
                    "epoch_active_on_anvil": active == "true",
                    "exhausted_quote_status": rejected,
                    "replay_after_restart_status": replay,
                    "payment_transaction": receipt["transaction"],
                    "fees": fees,
                },
                indent=2,
            )
            + "\n"
        )
        print(
            "Rent smoke test passed: observed blocks consumed credits, the epoch closed on Anvil, and the receipt survived restart"
        )


if __name__ == "__main__":
    main()
