"""Measure pooled prefix charges and accrued rebates on a disposable Anvil chain."""

import argparse
import json
import subprocess
import tempfile
from contextlib import ExitStack
from pathlib import Path

from local_chain import ROOT, LocalChain, port, stop, wait_http
from vllm_accounting import Gateway

CHECKPOINTS = (1, 2, 5, 10, 30)


def token_balance(chain: LocalChain, reader: str) -> int:
    return int(
        chain.call(chain.token, "balanceOf(address)(uint256)", reader).split()[0]
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    args.output.parent.mkdir(parents=True, exist_ok=True)

    with ExitStack() as stack:
        scratch = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        log = stack.enter_context(args.output.with_suffix(".log").open("w"))

        def start(*command: str, cwd: Path = ROOT, env: dict | None = None) -> None:
            process = subprocess.Popen(
                command, cwd=cwd, env=env, stdout=log, stderr=log
            )
            stack.callback(stop, process)

        mock_port, gateway_port = port(), port()
        upstream = f"http://127.0.0.1:{mock_port}"
        start(
            str(ROOT / "serving/mock-vllm/.venv/bin/python"),
            "-m",
            "mock_vllm",
            "--port",
            str(mock_port),
            "--zmq",
            "tcp://127.0.0.1:*",
            cwd=ROOT / "serving/mock-vllm",
        )
        wait_http(f"{upstream}/metrics")
        chain = LocalChain.start(start, max(CHECKPOINTS))
        model = "splitfill-benchmark"
        database = scratch / "gateway.sqlite3"
        pool, env = chain.gateway(stack, model, upstream, database, gateway_port)
        start(str(ROOT / "target/debug/splitfill-gateway"), env=env)
        wait_http(f"http://127.0.0.1:{gateway_port}/healthz")
        gateway = Gateway(model, gateway_port, pool, database)
        reads, checkpoints = [], []
        for index, reader in enumerate(chain.accounts[1:], start=1):
            before = token_balance(chain, reader)
            quote, _, receipt = gateway.record(chain, index, index)
            paid = before - token_balance(chain, reader)
            if paid != int(quote["prefix_price"]):
                raise RuntimeError(
                    f"reader {index} paid a different amount than quoted"
                )
            reads.append(
                {
                    "reader_index": index,
                    "paid": paid,
                    "transaction": receipt["transaction"],
                }
            )
            if index not in CHECKPOINTS:
                continue
            claims = [
                int(
                    chain.call(
                        chain.vault,
                        "claimable(bytes32,uint256,address)(uint128)",
                        pool,
                        "1",
                        reader,
                    ).split()[0]
                )
                for reader in chain.accounts[1 : index + 1]
            ]
            net = [
                read["paid"] - claim for read, claim in zip(reads, claims, strict=True)
            ]
            solo = reads[0]["paid"]
            checks = range(1, index + 1)
            if net != [
                (solo + join - 1) // join - solo * (index - join) // (join * index)
                for join in checks
            ]:
                raise RuntimeError(
                    f"vault net cost did not match the expected split at N={index}"
                )
            checkpoints.append(
                {
                    "readers": index,
                    "single_reader_baseline_per_reader": solo,
                    "pooled_net_cost_min": min(net),
                    "pooled_net_cost_max": max(net),
                    "pooled_net_cost_total": sum(net),
                    "pooled_net_cost_by_reader": net,
                    "claimable_by_reader": claims,
                }
            )
            print(
                f"N={index} baseline={solo} pooled net={min(net)}..{max(net)}",
                flush=True,
            )

    args.output.write_text(
        json.dumps(
            {
                "network": "Anvil",
                "units": "test USDC base units",
                "pool": pool,
                "reads": reads,
                "checkpoints": checkpoints,
            },
            indent=2,
        )
        + "\n"
    )


if __name__ == "__main__":
    main()
