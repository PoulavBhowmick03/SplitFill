"""Run 30 LangGraph analysts against one paid local SplitFill pool."""

import argparse
import json
import subprocess
import tempfile
from contextlib import ExitStack
from pathlib import Path
from typing import Literal, TypedDict

from splitfill import Client, PaymentPolicy, ReadRequest
from eth_account import Account
from langgraph.graph import END, START, StateGraph

from bench.local_chain import COST, MNEMONIC, ROOT, LocalChain, port, stop, wait_http

TOPICS = (
    "fare revenue",
    "the weekend schedule",
    "operating expenses",
    "electricity prices",
    "maintenance costs",
    "the fleet inspection",
    "the next inspection",
    "the existing fare structure",
    "the station platform",
    "the service depots",
)
LENSES = (
    "Summarize what the report says about {topic}.",
    "Identify any figures or dates the report gives for {topic}.",
    "Explain what the report says about changes to {topic}.",
)


class Analyst(TypedDict):
    arrival: int
    cohort: Literal["batch", "urgent"]
    question: str


class ReadState(TypedDict, total=False):
    analyst: Analyst
    index: int
    request: ReadRequest
    result: dict


def read_graph(chain: LocalChain, client: Client, pool: str, model: str):
    policy = PaymentPolicy(
        chain_id=31337, asset=chain.token, recipient=chain.operator, max_amount=COST
    )

    def prepare(state: ReadState) -> dict:
        return {
            "request": ReadRequest(
                pool_id=pool, model=model, question=state["analyst"]["question"]
            )
        }

    def pay(state: ReadState) -> dict:
        analyst = state["analyst"]
        index = state["index"]
        key = Account.from_mnemonic(
            MNEMONIC, account_path=f"m/44'/60'/0'/0/{analyst['arrival']}"
        )
        if key.address.lower() != chain.accounts[analyst["arrival"]].lower():
            raise RuntimeError("Anvil wallet does not match the analyst")
        request = state["request"]
        signed = client.sign(client.quote(request), policy, key.key)
        if signed.amount != (COST + index - 1) // index:
            raise RuntimeError("gateway quote does not match the expected join")
        output, receipt = client.submit(signed)
        if output["splitfill"]["reader_index"] != index:
            raise RuntimeError("receipt does not match the expected join")
        return {
            "result": {
                **analyst,
                "index": index,
                "paid": signed.amount,
                "transaction": receipt.transaction,
                "cachedTokens": output["usage"]["prompt_tokens_details"][
                    "cached_tokens"
                ],
                **(
                    {"verifiedName": output["splitfill"]["verified_name"]}
                    if "verified_name" in output.get("splitfill", {})
                    else {}
                ),
            }
        }

    graph = StateGraph(ReadState)
    graph.add_node("prepare", prepare)
    graph.add_node("pay", pay)
    graph.add_edge(START, "prepare")
    graph.add_edge("prepare", "pay")
    graph.add_edge("pay", END)
    return graph.compile()


def publish(path: Path, pool: str, receipts: list[dict]) -> None:
    tmp = path.with_suffix(".tmp")
    tmp.write_text(
        json.dumps(
            {
                "network": "Anvil",
                "inference": "mock-vLLM",
                "pool": pool,
                "target": 30,
                "receipts": receipts,
            },
            indent=2,
        )
        + "\n"
    )
    tmp.replace(path)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    Account.enable_unaudited_hdwallet_features()
    queue: list[Analyst] = [
        {
            "arrival": i,
            "cohort": "urgent" if i % 6 == 0 else "batch",
            "question": lens.format(topic=topic),
        }
        for i, (lens, topic) in enumerate(
            ((lens, topic) for lens in LENSES for topic in TOPICS), start=1
        )
    ]
    # The founder opens the pool. The demo scheduler dispatches urgent queued
    # reads ahead of batch reads, preserving arrival order within each cohort.
    order = [
        queue[0],
        *sorted(queue[1:], key=lambda analyst: analyst["cohort"] != "urgent"),
    ]

    with ExitStack() as stack:
        scratch = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        log = stack.enter_context((scratch / "services.log").open("w+"))

        def start(*command: str, cwd: Path = ROOT, env: dict | None = None) -> None:
            process = subprocess.Popen(
                command, cwd=cwd, env=env, stdout=log, stderr=log
            )
            stack.callback(stop, process)

        try:
            mock_port, gateway_port = port(), port()
            upstream = f"http://127.0.0.1:{mock_port}"
            base = f"http://127.0.0.1:{gateway_port}"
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
            wait_http(upstream + "/metrics")
            chain = LocalChain.start(start, len(order))
            model = "splitfill-analysts"
            pool, env = chain.gateway(
                stack, model, upstream, scratch / "gateway.sqlite3", gateway_port
            )
            start(str(ROOT / "target/debug/splitfill-gateway"), env=env)
            wait_http(base + "/healthz")
            client = stack.enter_context(Client(base))
            if pool not in {entry.pool_id for entry in client.pools()}:
                raise RuntimeError("pool discovery did not return the registered pool")
            agent = read_graph(chain, client, pool, model)
            receipts: list[dict] = []
            publish(args.output, pool, receipts)
            for index, analyst in enumerate(order, start=1):
                result = agent.invoke({"analyst": analyst, "index": index})["result"]
                claimable = int(
                    chain.call(
                        chain.vault,
                        "claimable(bytes32,uint256,address)(uint128)",
                        pool,
                        "1",
                        chain.accounts[1],
                    ).split()[0]
                )
                if claimable != COST * (index - 1) // index:
                    raise RuntimeError(
                        "founder claimable rebate differs from expected entitlement"
                    )
                result["founderNet"] = COST - claimable
                receipts.append(result)
                publish(args.output, pool, receipts)
                print(
                    f"{index:2}/30  {analyst['cohort']:6}  analyst {analyst['arrival']:2}  founder net {result['founderNet']:6}",
                    flush=True,
                )
            if len({row["transaction"] for row in receipts}) != len(order):
                raise RuntimeError("multiple reads share a transaction")
        except Exception:
            log.seek(0)
            print(log.read())
            raise


if __name__ == "__main__":
    main()
