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


def cast_json(raw: str) -> dict:
    """Foundry 1.9 wraps `--json` output as {schema_version, success, data}."""
    value = json.loads(raw)
    if isinstance(value, dict) and "schema_version" in value and "data" in value:
        return value["data"]
    return value


def send(target: str, signature: str, *args: str) -> None:
    receipt = cast_json(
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


def operator_targets() -> tuple[str, str]:
    """The loopback gateway and the registry, after checking the chain."""
    chain_id = int(cast("chain-id"))
    if chain_id not in (31337, 84532):
        raise ValueError("operator supports Anvil and Base Sepolia only")
    gateway = os.environ.get("SPLITFILL_OPERATOR_GATEWAY", "http://127.0.0.1:8080")
    url = urlsplit(gateway)
    if url.scheme != "http" or url.hostname not in ("127.0.0.1", "::1"):
        raise ValueError("use the private loopback gateway for operator requests")
    return gateway, os.environ["SPLITFILL_REGISTRY"]


def registry_state(registry: str, identity: str) -> tuple[str, int, bool]:
    """The registered content hash, the current epoch and whether it is open."""
    state = cast(
        "call", registry, "pools(bytes32)(bytes32,string,string,uint256,bool)", identity
    ).splitlines()
    return state[0], int(state[-2].split()[0]), state[-1] == "true"


def list_pool(
    gateway: str, model: str, document: str, epoch: int, library: dict | None = None
) -> dict:
    body = {"document": document, "model": model, "epoch": epoch}
    if library is not None:
        body["library"] = library
    response = httpx.post(
        gateway.rstrip("/") + "/v1/operator/pools",
        json=body,
        headers={
            "Authorization": "Bearer " + os.environ["SPLITFILL_MARKET_ADMIN_TOKEN"]
        },
        timeout=60,
        trust_env=False,
    )
    if response.is_error:
        raise RuntimeError(f"gateway answered {response.status_code}: {response.text}")
    return response.json()


def open_pool(model: str, text: str, library: dict | None = None) -> dict:
    """Register a public document, start epoch 1 and list it on the gateway.

    Safe to repeat: a registered pool is not registered again, and the gateway returns
    the existing listing for the same epoch.
    """
    gateway, registry = operator_targets()
    document = canonical_document(text)
    content_hash = "0x" + keccak(document.encode()).hex()
    identity = pool_id(model, document)
    existing_hash, epoch, active = registry_state(registry, identity)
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
            model,
        )
    elif existing_hash.lower() != content_hash:
        raise RuntimeError("registered content hash differs from the supplied file")
    if not active:
        if epoch != 0:
            raise RuntimeError("use --rollover to reopen an exhausted epoch")
        send(registry, "startEpoch(bytes32)", identity)
        epoch = 1
    return list_pool(gateway, model, document, epoch, library)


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
    text = args.document.read_text()
    if args.rollover is None:
        print(json.dumps(open_pool(args.model, text), indent=2))
        return
    gateway, registry = operator_targets()
    document = canonical_document(text)
    identity = pool_id(args.model, document)
    _, epoch, active = registry_state(registry, identity)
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
                    raise RuntimeError("rent checkpoint does not belong to this pool")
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
    print(json.dumps(list_pool(gateway, args.model, document, epoch), indent=2))


if __name__ == "__main__":
    main()
