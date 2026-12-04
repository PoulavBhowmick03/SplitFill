"""Publish a public document or roll an exhausted pool to its next epoch."""

import argparse
import base64
import json
import os
import subprocess
import time
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from splitfill import canonical_document, pool_id
from eth_hash.auto import keccak

from bench.rent_checkpoint import read_checkpoint


def cast(*arguments: str) -> str:
    result = subprocess.run(
        ["cast", *arguments, "--rpc-url", os.environ["SPLITFILL_RPC_URL"]],
        check=True,
        capture_output=True,
        text=True,
        timeout=60,
    )
    return result.stdout.strip()


def send(target: str, signature: str, *args: str) -> None:
    receipt = json.loads(
        cast(
            "send",
            "--json",
            "--keystore",
            os.environ["SPLITFILL_OPERATOR_KEYSTORE"],
            "--password-file",
            os.environ["SPLITFILL_OPERATOR_PASSWORD_FILE"],
            target,
            signature,
            *args,
        )
    )
    if receipt["status"] != "0x1":
        raise RuntimeError("operator transaction reverted")
    print(receipt["transactionHash"], flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("model")
    parser.add_argument("document", type=Path)
    parser.add_argument("--rollover", type=int, metavar="EXHAUSTED_EPOCH")
    parser.add_argument(
        "--watch",
        action="store_true",
        help="Wait for the selected epoch to exhaust rent",
    )
    args = parser.parse_args()
    if args.watch and args.rollover is None:
        parser.error("--watch requires --rollover")
    chain_id = int(cast("chain-id"))
    if chain_id not in (31337, 84532):
        raise ValueError("operator supports Anvil and Base Sepolia only")
    registry = os.environ["SPLITFILL_REGISTRY"]
    gateway = os.environ.get("SPLITFILL_OPERATOR_GATEWAY", "http://127.0.0.1:8080")
    url = urlsplit(gateway)
    if url.scheme != "http" or url.hostname not in ("127.0.0.1", "::1"):
        raise ValueError("use the private loopback gateway for operator requests")
    document = canonical_document(args.document.read_text())
    content_hash = "0x" + keccak(document.encode()).hex()
    identity = pool_id(args.model, document)
    state = cast(
        "call", registry, "pools(bytes32)(bytes32,string,string,uint256,bool)", identity
    ).splitlines()
    existing_hash = state[0]
    epoch = int(state[-2].split()[0])
    active = state[-1] == "true"

    if args.rollover is None:
        if existing_hash == "0x" + "00" * 32:
            uri = (
                "data:text/plain;charset=utf-8;base64,"
                + base64.b64encode(document.encode()).decode()
            )
            send(
                registry,
                "register(bytes32,bytes32,string,string)",
                identity,
                content_hash,
                uri,
                args.model,
            )
        elif existing_hash.lower() != content_hash:
            raise RuntimeError("registered content hash differs from the supplied file")
        if not active:
            if epoch != 0:
                raise RuntimeError("use --rollover to reopen an exhausted epoch")
            send(registry, "startEpoch(bytes32)", identity)
            epoch = 1
    else:
        closed = args.rollover
        if epoch == closed:
            path = (
                Path(os.environ["SPLITFILL_MARKET_CATALOG"])
                / f"{identity}-{closed}.sqlite3"
            )
            while True:
                try:
                    checkpoint = read_checkpoint(path)
                except ValueError:
                    if not args.watch:
                        raise
                else:
                    if checkpoint["SPLITFILL_POOL_ID"] != identity:
                        raise RuntimeError(
                            "rent checkpoint does not belong to this pool"
                        )
                    if checkpoint["SPLITFILL_RENT_REMAINING"] == "0":
                        break
                    if not args.watch:
                        raise RuntimeError("rent remains available")
                time.sleep(2)
            if active:
                send(
                    registry,
                    "checkpointRent(bytes32,uint256,uint64,uint128)",
                    identity,
                    str(closed),
                    checkpoint["SPLITFILL_RENT_STEP"],
                    "0",
                )
            send(registry, "startEpoch(bytes32)", identity)
        elif not active or epoch != closed + 1:
            raise RuntimeError("registry is not at the requested transition")
        epoch = closed + 1

    response = httpx.post(
        gateway.rstrip("/") + "/v1/operator/pools",
        json={"document": document, "model": args.model, "epoch": epoch},
        headers={
            "Authorization": "Bearer " + os.environ["SPLITFILL_MARKET_ADMIN_TOKEN"]
        },
        timeout=60,
        trust_env=False,
    )
    response.raise_for_status()
    print(json.dumps(response.json(), indent=2))


if __name__ == "__main__":
    main()
