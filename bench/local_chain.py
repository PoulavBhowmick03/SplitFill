"""Disposable Anvil setup shared by the local demo and accounting benchmark."""

import base64
import json
import os
import secrets
import socket
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import ExitStack
from dataclasses import dataclass
from pathlib import Path
from typing import Callable
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from serving.local_facilitator import LocalFacilitator  # noqa: E402

# This public mnemonic is used only on a fresh, disposable loopback chain.
MNEMONIC = "test test test test test test test test test test test junk"
COST = 100_000


def run(*args: str, cwd: Path = ROOT, env: dict[str, str] | None = None) -> str:
    outcome = subprocess.run(
        args, cwd=cwd, env=env, capture_output=True, text=True, timeout=30
    )
    if outcome.returncode:
        raise RuntimeError(outcome.stderr.strip() or outcome.stdout.strip())
    return outcome.stdout.strip()


def http(
    url: str, body: dict | None = None, headers: dict | None = None
) -> tuple[int, dict, dict]:
    request_headers = {"Content-Type": "application/json", **(headers or {})}
    request = Request(
        url, json.dumps(body).encode() if body is not None else None, request_headers
    )
    try:
        response = urlopen(request, timeout=40)
    except HTTPError as error:
        response = error
    with response:
        data = response.read()
        try:
            value = json.loads(data) if data else {}
        except json.JSONDecodeError:
            value = {"error": data.decode(errors="replace")}
        return (
            response.status,
            value,
            {key.lower(): value for key, value in response.headers.items()},
        )


def wait_http(url: str, body: dict | None = None) -> None:
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        try:
            if http(url, body)[0] in (200, 204):
                return
        except (OSError, URLError):
            pass
        time.sleep(0.1)
    raise RuntimeError(f"timed out waiting for {url}")


def port() -> int:
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]


def stop(process: subprocess.Popen) -> None:
    if process.poll() is not None:
        return
    process.terminate()
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=5)


def b64(value: dict) -> str:
    return base64.b64encode(json.dumps(value).encode()).decode()


def decoded(header: str) -> dict:
    return json.loads(base64.b64decode(header))


@dataclass
class LocalChain:
    rpc: str
    accounts: list[str]
    token: str
    registry: str
    vault: str
    mnemonic: str = MNEMONIC

    @property
    def operator(self) -> str:
        return self.accounts[0]

    @classmethod
    def start(
        cls,
        start: Callable,
        readers: int,
        *,
        mnemonic: str = MNEMONIC,
        block_time: int | None = None,
    ) -> "LocalChain":
        rpc_port = port()
        rpc = f"http://127.0.0.1:{rpc_port}"
        start(
            "anvil",
            "--quiet",
            "--host",
            "127.0.0.1",
            "--port",
            str(rpc_port),
            "--mnemonic",
            mnemonic,
            "--accounts",
            str(readers + 1),
            *(("--block-time", str(block_time)) if block_time is not None else ()),
        )
        wait_http(
            rpc, {"jsonrpc": "2.0", "id": 1, "method": "eth_chainId", "params": []}
        )
        accounts = json.loads(run("cast", "rpc", "--rpc-url", rpc, "eth_accounts"))

        def deploy(contract: str, *args: str) -> str:
            constructor = ("--constructor-args", *args) if args else ()
            raw = run(
                "forge",
                "create",
                contract,
                "--rpc-url",
                rpc,
                "--from",
                accounts[0],
                "--unlocked",
                "--broadcast",
                "--json",
                *constructor,
                cwd=ROOT / "contracts",
            )
            return json.loads(raw)["deployedTo"]

        token = deploy("script/LocalUSDC.sol:LocalUSDC")
        with tempfile.TemporaryDirectory() as artifacts:
            run(
                "forge",
                "script",
                "script/Deploy.s.sol:DeploySplitFill",
                "--rpc-url",
                rpc,
                "--sender",
                accounts[0],
                "--unlocked",
                "--broadcast",
                cwd=ROOT / "contracts",
                env={
                    **os.environ,
                    "SPLITFILL_OPERATOR_ADDRESS": accounts[0],
                    "SPLITFILL_USDC": token,
                    "FOUNDRY_BROADCAST": artifacts,
                },
            )
            deployment = json.loads(
                (
                    Path(artifacts) / "Deploy.s.sol" / "31337" / "run-latest.json"
                ).read_text()
            )
        deployed = {
            row["contractName"]: row["contractAddress"]
            for row in deployment["transactions"]
        }
        chain = cls(
            rpc,
            accounts,
            token,
            deployed["PoolRegistry"],
            deployed["RebateVault"],
            mnemonic,
        )
        for reader in accounts[1:]:
            chain.send(token, "mint(address,uint256)", reader, "1000000")
        return chain

    def send(
        self, address: str, signature: str, *args: str, sender: str | None = None
    ) -> dict:
        result = json.loads(
            run(
                "cast",
                "send",
                address,
                signature,
                *args,
                "--from",
                sender or self.operator,
                "--rpc-url",
                self.rpc,
                "--unlocked",
                "--json",
            )
        )
        if result["status"] != "0x1":
            raise RuntimeError(
                f"Anvil transaction reverted: {result['transactionHash']}"
            )
        return result

    def call(self, address: str, signature: str, *args: str) -> str:
        return run("cast", "call", address, signature, *args, "--rpc-url", self.rpc)

    def block_timestamp(self) -> int:
        block = json.loads(
            run("cast", "block", "latest", "--rpc-url", self.rpc, "--json")
        )
        return int(block["timestamp"], 16)

    def sign_offer(self, terms: dict, index: int) -> dict:
        now = self.block_timestamp()
        auth = {
            "from": self.accounts[index],
            "to": self.operator,
            "value": terms["accepts"][0]["amount"],
            "validAfter": str(now - 5),
            "validBefore": str(now + 55),
            "nonce": "0x" + secrets.token_hex(32),
        }
        digest = self.call(
            self.token,
            "authorizationDigest(address,address,uint256,uint256,uint256,bytes32)(bytes32)",
            *auth.values(),
        )
        signature = run(
            "cast",
            "wallet",
            "sign",
            "--no-hash",
            "--mnemonic",
            self.mnemonic,
            "--mnemonic-index",
            str(index),
            digest,
        )
        return {
            "x402Version": 2,
            "resource": terms["resource"],
            "accepted": terms["accepts"][0],
            "payload": {"signature": signature, "authorization": auth},
        }

    def pool_metadata(self, model: str) -> tuple[str, str]:
        document = (ROOT / "fixtures/docs/filing.txt").read_bytes().decode().strip()
        content_hash = run("cast", "keccak", "0x" + document.encode().hex())
        framed = "".join(
            len(value.encode()).to_bytes(8, "big").hex() + value.encode().hex()
            for value in (model, "splitfill-text-v1")
        )
        return run("cast", "keccak", "0x" + framed + content_hash[2:]), content_hash

    def gateway(
        self,
        stack: ExitStack,
        model: str,
        upstream: str,
        database: Path,
        gateway_port: int,
        *,
        lost_response: bool = False,
        facilitator_url: str | None = None,
    ) -> tuple[str, dict[str, str]]:
        pool, content_hash = self.pool_metadata(model)
        with tempfile.TemporaryDirectory() as artifacts:
            run(
                "forge",
                "script",
                "script/RegisterPool.s.sol:RegisterSplitFillPool",
                "--rpc-url",
                self.rpc,
                "--sender",
                self.operator,
                "--unlocked",
                "--broadcast",
                cwd=ROOT / "contracts",
                env={
                    **os.environ,
                    "SPLITFILL_REGISTRY": self.registry,
                    "SPLITFILL_OPERATOR_ADDRESS": self.operator,
                    "SPLITFILL_POOL_ID": pool,
                    "SPLITFILL_CONTENT_HASH": content_hash,
                    "SPLITFILL_MODEL": model,
                    "SPLITFILL_PUBLIC_DOCUMENT_URI": "urn:splitfill:fixture:filing",
                    "FOUNDRY_BROADCAST": artifacts,
                },
            )
        if facilitator_url is None:
            facilitator = LocalFacilitator(
                self.rpc,
                self.operator,
                self.token,
                self.vault,
                pool,
                COST,
                drop_index=2 if lost_response else None,
                interrupt_index=3 if lost_response else None,
            ).server()
            stack.callback(facilitator.server_close)
            threading.Thread(target=facilitator.serve_forever, daemon=True).start()
            stack.callback(facilitator.shutdown)
            facilitator_url = f"http://127.0.0.1:{facilitator.server_port}"
        return pool, {
            **os.environ,
            "SPLITFILL_BIND": f"127.0.0.1:{gateway_port}",
            "SPLITFILL_PUBLIC_URL": f"http://127.0.0.1:{gateway_port}",
            "SPLITFILL_DATABASE": str(database),
            "SPLITFILL_SALT_SECRET": secrets.token_hex(32),
            "SPLITFILL_CHAIN_ID": "31337",
            "SPLITFILL_MODEL": model,
            "SPLITFILL_PREFIX_COST": str(COST),
            "SPLITFILL_RPC_URL": self.rpc,
            "SPLITFILL_VAULT": self.vault,
            "SPLITFILL_USDC": self.token,
            "SPLITFILL_TOKEN_NAME": "SplitFill Test USDC",
            "SPLITFILL_TOKEN_VERSION": "2",
            "SPLITFILL_PAY_TO": self.operator,
            "SPLITFILL_DISCOVERY_DELAY_SECONDS": "60",
            "SPLITFILL_FACILITATOR_URL": facilitator_url,
            "SPLITFILL_SETTLEMENT_MODE": "atomic",
            "VLLM_URL": upstream,
        }
