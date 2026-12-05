"""ENS-mode end to end on the local stack.

Four readers pay the gateway on a local Anvil chain. The gateway checks each
claimed name with the real ens/ verifier, which reads a local fork of Sepolia
where one reader's ENSIP-28 consent has been published.

  reader 1  claims its own name, consent published   -> verified_name set
  reader 2  claims its own name, no consent          -> no verified_name, read settles
  reader 3  claims reader 1's name                   -> no verified_name, read settles
  reader 4  claims nothing                           -> no verified_name

Needs SPLITFILL_ENS_OWNER (the address that owns the name on Sepolia) and a
Sepolia RPC to fork (SPLITFILL_ENS_FORK_RPC, default a public one). It forks
only: nothing is sent to Sepolia.
"""

import argparse
import json
import os
import subprocess
import sys
import tempfile
import time
from contextlib import ExitStack
from pathlib import Path

from eth_account import Account
from local_chain import (
    MNEMONIC,
    ROOT,
    LocalChain,
    b64,
    decoded,
    http,
    port,
    stop,
    wait_http,
)

from splitfill.identity import sign_consent

SEPOLIA = 11155111
LOCAL_CHAIN = 31337


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--name", default=os.environ.get("SPLITFILL_ENS_NAME", "splitfill.eth")
    )
    options = parser.parse_args()
    owner = os.environ.get("SPLITFILL_ENS_OWNER")
    if not owner:
        sys.exit("set SPLITFILL_ENS_OWNER to the address that owns the name")
    fork_rpc = os.environ.get(
        "SPLITFILL_ENS_FORK_RPC", "https://ethereum-sepolia-rpc.publicnode.com"
    )

    with ExitStack() as stack:
        scratch = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        logs = stack.enter_context((scratch / "process.log").open("w+"))

        def start(*args: str, cwd: Path = ROOT, env: dict | None = None):
            process = subprocess.Popen(args, cwd=cwd, env=env, stdout=logs, stderr=logs)
            stack.callback(stop, process)
            return process

        try:
            fork_port, verifier_port = port(), port()
            mock_port, gateway_port = port(), port()
            fork = f"http://127.0.0.1:{fork_port}"
            base = f"http://127.0.0.1:{gateway_port}"
            chat = f"{base}/v1/chat/completions"

            start("anvil", "--fork-url", fork_rpc, "--port", str(fork_port), "--silent")
            wait_http(
                fork, {"jsonrpc": "2.0", "id": 1, "method": "eth_chainId", "params": []}
            )

            chain = LocalChain.start(start, 4)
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

            # Reader 1 signs a consent for its name on the local chain id. The
            # owner of the name publishes it on the fork.
            Account.enable_unaudited_hdwallet_features()
            signers = [
                Account.from_mnemonic(MNEMONIC, account_path=f"m/44'/60'/0'/0/{i}")
                for i in range(1, 5)
            ]
            names = [f"e2e-reader-{i}.{options.name}" for i in range(1, 5)]
            expires = int(time.time()) + 3600
            consent = sign_consent(
                names[0],
                signers[0].key,
                ens_chain_id=SEPOLIA,
                account_chain_id=LOCAL_CHAIN,
                expires_at=expires,
            )
            seeded = subprocess.run(
                ["node", "--experimental-strip-types", "src/e2e-seed.ts"],
                cwd=ROOT / "ens",
                input=json.dumps(
                    {
                        "rpc": fork,
                        "name": options.name,
                        "owner": owner,
                        "accountChainId": LOCAL_CHAIN,
                        "agents": [
                            {
                                "name": consent.name,
                                "account": consent.account,
                                "expiresAt": str(consent.expires_at),
                                "signature": consent.signature,
                            }
                        ],
                    }
                ),
                capture_output=True,
                text=True,
                check=True,
            )
            print("seeded:", seeded.stdout.strip())

            start(
                "node",
                "--experimental-strip-types",
                "src/server.ts",
                cwd=ROOT / "ens",
                env={
                    **os.environ,
                    "SPLITFILL_ENS_RPC_URL": fork,
                    "SPLITFILL_ENS_CHAIN_ID": str(SEPOLIA),
                    "ENS_VERIFIER_PORT": str(verifier_port),
                },
            )
            wait_http(f"http://127.0.0.1:{verifier_port}/healthz")

            pool, gateway_env = chain.gateway(
                stack, "mock", mock, scratch / "ledger.sqlite3", gateway_port
            )
            gateway_env["SPLITFILL_ENS_VERIFIER_URL"] = (
                f"http://127.0.0.1:{verifier_port}"
            )
            start(str(ROOT / "target/debug/splitfill-gateway"), env=gateway_env)
            wait_http(f"{base}/healthz")

            claims = [names[0], names[1], names[0], None]
            expected = [names[0], None, None, None]
            labels = ["valid consent", "no consent", "someone else's name", "no claim"]
            for index, (claim, want, label) in enumerate(
                zip(claims, expected, labels, strict=True), 1
            ):
                body = {
                    "model": "mock",
                    "messages": [{"role": "user", "content": f"Question {index}?"}],
                }
                headers = {"X-SplitFill-Pool": pool}
                status, _, response = http(chat, body, headers)
                assert status == 402, status
                terms = decoded(response["payment-required"])
                proof = {
                    **headers,
                    "PAYMENT-SIGNATURE": b64(chain.sign_offer(terms, index)),
                }
                if claim:
                    proof["X-SplitFill-Name"] = claim
                status, output, _ = http(chat, body, proof)
                got = output.get("splitfill", {}).get("verified_name")
                assert status == 200, (label, status, output)
                assert got == want, (label, got, want)
                print(f"reader {index} ({label}): settled, verified_name={got}")
            print(
                "PASSED: verified names reach receipts, and bad claims never block a read"
            )
        except BaseException:
            logs.flush()
            logs.seek(0)
            print(logs.read()[-4000:], file=sys.stderr)
            raise


if __name__ == "__main__":
    main()
