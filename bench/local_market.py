"""Start the interactive market with a disposable chain and funded buyer wallets."""

import argparse
import json
import os
import secrets
import signal
import subprocess
import threading
from contextlib import ExitStack
from pathlib import Path

import sys

import httpx
from splitfill import canonical_document, pool_id
from eth_account import Account
from eth_hash.auto import keccak

from facilitated_demo import provider, serve
from local_chain import COST, ROOT, LocalChain, port, stop, wait_http
from serving.facilitated_settlement import Settings, Settlement

PUBLISH_FEE = 10_000
# Real public documents. Sources and licences: fixtures/docs/README.md.
DOCUMENTS = (
    "eip-3009",
    "arxiv-2502.07776",
    "gettysburg-address",
    "bls-employment-situation-2026-11",
)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=18420)
    parser.add_argument("--state", type=Path, required=True)
    parser.add_argument(
        "--url", help="Use a loopback vLLM service instead of the simulator"
    )
    parser.add_argument("--model", default="splitfill-a")
    parser.add_argument(
        "--check",
        action="store_true",
        help="Publish the documents, check that each pool serves its text, and exit",
    )
    args = parser.parse_args()
    if args.url:
        upstream = httpx.URL(args.url)
        if upstream.host not in ("127.0.0.1", "localhost", "::1"):
            parser.error("the interactive Anvil market accepts only a loopback engine")
    os.umask(0o077)
    state = args.state.resolve()
    state.mkdir(mode=0o700, parents=False, exist_ok=False)
    Account.enable_unaudited_hdwallet_features()
    operator, mnemonic = Account.create_with_mnemonic()
    shutdown = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: shutdown.set())
    signal.signal(signal.SIGINT, lambda *_: shutdown.set())

    with ExitStack() as stack:
        log = stack.enter_context((state / "services.log").open("w"))

        def start(*command: str, cwd: Path = ROOT, env: dict | None = None):
            process = subprocess.Popen(
                command, cwd=cwd, env=env, stdout=log, stderr=log
            )
            stack.callback(stop, process)
            return process

        upstream_url = args.url
        if upstream_url is None:
            number = port()
            upstream_url = f"http://127.0.0.1:{number}"
            start(
                str(ROOT / "serving/mock-vllm/.venv/bin/python"),
                "-m",
                "mock_vllm",
                "--port",
                str(number),
                "--zmq",
                "tcp://127.0.0.1:*",
                cwd=ROOT / "serving/mock-vllm",
            )
        wait_http(upstream_url + "/metrics")
        chain = LocalChain.start(start, 2, mnemonic=mnemonic, block_time=1)
        provider_url = serve(stack, provider(chain, [], inject_failures=False))
        bridge = Settlement(
            Settings(
                chain.rpc,
                provider_url,
                31337,
                chain.token,
                chain.vault,
                None,
                COST,
                None,
                PUBLISH_FEE,
            ),
            operator,
            state / "settlement.sqlite3",
        )
        stack.callback(bridge.close)
        facilitator = serve(stack, bridge.server(port()))
        gateway_port = port()
        base = f"http://127.0.0.1:{args.port}"
        private_url = f"http://127.0.0.1:{gateway_port}"
        admin = secrets.token_hex(32)
        model = args.model if args.url else "mock"
        env = {
            **os.environ,
            "SPLITFILL_CHAIN_ID": "31337",
            "SPLITFILL_SETTLEMENT_MODE": "facilitated",
            "SPLITFILL_RPC_URL": chain.rpc,
            "SPLITFILL_VAULT": chain.vault,
            "SPLITFILL_REGISTRY": chain.registry,
            "SPLITFILL_USDC": chain.token,
            "SPLITFILL_TOKEN_NAME": "SplitFill Test USDC",
            "SPLITFILL_TOKEN_VERSION": "2",
            "SPLITFILL_PAY_TO": chain.operator,
            "SPLITFILL_PREFIX_COST": str(COST),
            "SPLITFILL_SALT_SECRET": secrets.token_hex(32),
            "SPLITFILL_MARKET_CATALOG": str(state / "catalog"),
            "SPLITFILL_MARKET_ADMIN_TOKEN": admin,
            "SPLITFILL_BIND": f"127.0.0.1:{gateway_port}",
            "SPLITFILL_PUBLIC_URL": base,
            "SPLITFILL_FACILITATOR_URL": facilitator,
            "VLLM_URL": upstream_url,
            "SPLITFILL_DISCOVERY_DELAY_SECONDS": "0",
            # Any wallet can publish a public document for the fee (POST /v1/pools).
            "SPLITFILL_PUBLISH_ENABLED": "true",
            "SPLITFILL_PUBLISH_FEE": str(PUBLISH_FEE),
            "SPLITFILL_PUBLISH_MODELS": model,
            "SPLITFILL_PUBLISH_BLOCKLIST": str(state / "publish-blocklist.txt"),
        }
        for name in ("VLLM_KV_EVENTS", "SPLITFILL_RENT_INITIAL_BALANCE"):
            env.pop(name, None)
        gateway = start(str(ROOT / "target/debug/splitfill-gateway"), env=env)
        wait_http(private_url + "/healthz")
        # Publish with the operator tool, the same path the owner uses on testnet.
        password = secrets.token_urlsafe(24)
        (state / "operator.json").write_text(
            json.dumps(Account.encrypt(operator.key, password))
        )
        (state / "operator.password").write_text(password + "\n")
        operator_env = {
            **os.environ,
            "SPLITFILL_RPC_URL": chain.rpc,
            "SPLITFILL_REGISTRY": chain.registry,
            "SPLITFILL_OPERATOR_GATEWAY": private_url,
            "SPLITFILL_MARKET_ADMIN_TOKEN": admin,
            "SPLITFILL_OPERATOR_KEYSTORE": str(state / "operator.json"),
            "SPLITFILL_OPERATOR_PASSWORD_FILE": str(state / "operator.password"),
        }
        pools = []
        for name in DOCUMENTS:
            path = ROOT / "fixtures/docs" / f"{name}.txt"
            subprocess.run(
                [sys.executable, "-m", "serving.market_operator", model, str(path)],
                cwd=ROOT,
                env=operator_env,
                stdout=log,
                stderr=log,
                check=True,
                timeout=120,
            )
            document = canonical_document(path.read_text())
            identity = pool_id(model, document)
            served = httpx.get(
                f"{private_url}/v1/pools/{identity}/document", trust_env=False
            ).json()
            if served["document"] != document or served["content_hash"] != (
                "0x" + keccak(document.encode()).hex()
            ):
                raise RuntimeError(f"{name} is not served as published")
            pools.append(identity)
        listed = httpx.get(f"{private_url}/v1/pools", trust_env=False).json()
        if sorted(pool["pool_id"] for pool in listed["pools"]) != sorted(pools):
            raise RuntimeError("discovery does not list every published pool")
        if args.check:
            print(f"Published and checked {len(pools)} public documents", flush=True)
            return

        config = {
            "network": "eip155:31337",
            "asset": chain.token,
            "recipient": chain.operator,
            "rpc": chain.rpc,
            "model": model,
            "dashboard": base,
            "vault": chain.vault,
            "pools": pools,
            "buyers": chain.accounts[1:],
        }
        (state / "local-market.json").write_text(json.dumps(config, indent=2))
        for index in (1, 2):
            buyer = Account.from_mnemonic(
                mnemonic, account_path=f"m/44'/60'/0'/0/{index}"
            )
            password = secrets.token_urlsafe(24)
            (state / f"buyer-{index}.json").write_text(
                json.dumps(Account.encrypt(buyer.key, password))
            )
            (state / f"buyer-{index}.password").write_text(password + "\n")

        proxy = state / "Caddyfile"
        proxy.write_text(f"""{{
    admin off
    auto_https off
}}
http://127.0.0.1:{args.port} {{
    bind 127.0.0.1
    @api path /healthz /v1/chat/completions /v1/pools /v1/pools/* /v1/fees
    handle @api {{
        header Cache-Control no-store
        reverse_proxy {private_url}
    }}
    handle /local-market.json {{
        header Cache-Control no-store
        root * {json.dumps(str(state))}
        file_server
    }}
    handle {{
        root * {json.dumps(str(ROOT / "dashboard/out"))}
        file_server
    }}
}}
""")
        caddy = start("caddy", "run", "--config", str(proxy), "--adapter", "caddyfile")
        wait_http(base + "/healthz")
        print(f"SplitFill dashboard and buyer API: {base}", flush=True)
        print(f"Anvil RPC: {chain.rpc} · chain ID 31337", flush=True)
        print(f"Funded disposable wallets and addresses: {state}", flush=True)
        while not shutdown.wait(1):
            if gateway.poll() is not None or caddy.poll() is not None:
                raise RuntimeError(
                    f"local market service exited. See {state / 'services.log'}"
                )


if __name__ == "__main__":
    main()
