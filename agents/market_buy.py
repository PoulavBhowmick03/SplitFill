"""Discover a SplitFill pool by document bytes and purchase one budgeted read."""

import argparse
import fcntl
import json
import os
import time
from pathlib import Path

from splitfill import (
    Client,
    PaymentPolicy,
    PendingOperation,
    ReadRequest,
    SettlementUnknown,
    canonical_document,
)
from splitfill.client import SignedRead
from splitfill.identity import (
    ENS_REGISTRY_ADDRESS,
    EnsResolver,
    attach_claim,
    policy_for,
    sign_name_claim,
)
from eth_account import Account
from eth_hash.auto import keccak
from pydantic import SecretStr


def save(path: Path, data: dict) -> None:
    draft = path.with_suffix(".tmp")
    with draft.open("w") as file:
        file.write(json.dumps(data, indent=2) + "\n")
        file.flush()
        os.fsync(file.fileno())
    draft.replace(path)
    directory = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument("--gateway")
    target.add_argument(
        "--gateway-name", help="ENS name resolving agent-endpoint and payTo"
    )
    parser.add_argument(
        "--ens-rpc",
        default=os.environ.get("SPLITFILL_ENS_RPC_URL"),
        help="Ethereum or Sepolia RPC URL for ENS lookups",
    )
    parser.add_argument(
        "--ens-registry",
        default=os.environ.get("SPLITFILL_ENS_REGISTRY", ENS_REGISTRY_ADDRESS),
    )
    parser.add_argument(
        "--agent-name", help="Optional ENS subname claimed by the buyer"
    )
    parser.add_argument(
        "--ens-chain-id",
        type=int,
        default=int(os.environ.get("SPLITFILL_ENS_CHAIN_ID", "1")),
    )
    parser.add_argument("--model", required=True)
    parser.add_argument("--document", required=True, type=Path)
    parser.add_argument("--question", required=True)
    parser.add_argument("--max-amount", required=True, type=int, help="USDC base units")
    parser.add_argument(
        "--operation", required=True, type=Path, help="Private replay state"
    )
    parser.add_argument(
        "--wait", type=int, default=0, help="Seconds to wait for the original payment"
    )
    args = parser.parse_args()

    os.umask(0o077)
    args.operation.parent.mkdir(parents=True, exist_ok=True)
    with args.operation.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        buy(args)


def buy(args: argparse.Namespace) -> None:
    document = canonical_document(args.document.read_text())
    content = "0x" + keccak(document.encode()).hex()
    chain_id = int(os.environ["SPLITFILL_CHAIN_ID"])
    asset = os.environ["SPLITFILL_USDC"]
    if args.gateway_name:
        if not args.ens_rpc:
            raise ValueError(
                "provide --ens-rpc or SPLITFILL_ENS_RPC_URL with --gateway-name"
            )
        record = EnsResolver.from_rpc(
            args.ens_rpc, registry_address=args.ens_registry
        ).resolve_gateway(args.gateway_name)
        gateway_url = record.endpoint
        policy = policy_for(
            record, chain_id=chain_id, asset=asset, max_amount=args.max_amount
        )
    else:
        gateway_url = args.gateway
        policy = PaymentPolicy(
            chain_id=chain_id,
            asset=asset,
            recipient=os.environ["SPLITFILL_PAY_TO"],
            max_amount=args.max_amount,
        )
    with Client(gateway_url) as client:
        elapsed = time.monotonic()
        pools = client.pools(model=args.model, content_hash=content)
        if len(pools) != 1:
            raise RuntimeError("expected one pool for the selected document and model")
        pool = pools[0]
        request = ReadRequest(
            pool_id=pool.pool_id,
            model=args.model,
            question=args.question,
            max_tokens=16,
        )
        if args.operation.exists():
            retained = json.loads(args.operation.read_text())
            if retained["request"] != request.model_dump():
                raise ValueError(
                    "the retained authorization belongs to a different request"
                )
            if (
                retained["network"] != f"eip155:{policy.chain_id}"
                or retained["amount"] > policy.max_amount
            ):
                raise ValueError(
                    "the retained authorization is outside the payment policy"
                )
            signed = SignedRead(
                request,
                retained["endpoint"],
                SecretStr(retained["proof"]),
                retained["payer"],
                retained["network"],
                retained["amount"],
                retained.get("name"),
                retained.get("name_proof"),
            )
        else:
            quote = client.quote(request)
            print(
                json.dumps({"pool": pool.pool_id, "offer": quote.comparison}),
                flush=True,
            )
            key = Account.decrypt(
                Path(os.environ["SPLITFILL_BUYER_KEYSTORE"]).read_text(),
                Path(os.environ["SPLITFILL_BUYER_PASSWORD_FILE"])
                .read_text()
                .splitlines()[0],
            )
            signed = client.sign(quote, policy, key)
            if args.agent_name:
                claim = sign_name_claim(
                    args.agent_name, key, chain_id=args.ens_chain_id
                )
                signed = attach_claim(signed, claim)
            save(
                args.operation,
                {
                    "request": request.model_dump(),
                    "endpoint": signed.endpoint,
                    "proof": signed.proof.get_secret_value(),
                    "payer": signed.payer,
                    "network": signed.network,
                    "amount": signed.amount,
                    "name": signed.name,
                    "name_proof": signed.name_proof,
                    "started_at": time.time() - (time.monotonic() - elapsed),
                },
            )
        retained = json.loads(args.operation.read_text())
        operation = (
            PendingOperation.model_validate(retained["operation"])
            if "operation" in retained
            else None
        )
        deadline = time.monotonic() + args.wait
        while True:
            try:
                if operation:
                    result = client.resume(signed, operation)
                else:
                    result = client.start(signed)
                if not isinstance(result, PendingOperation):
                    output, receipt = result
                    break
                if operation is None:
                    operation = result
                    retained["operation"] = operation.model_dump()
                    save(args.operation, retained)
                if time.monotonic() + 4 > deadline:
                    print(operation.model_dump_json(), flush=True)
                    return
                time.sleep(4)
            except SettlementUnknown:
                if time.monotonic() + 4 > deadline:
                    raise
                time.sleep(4)
        report = {
            "receipt": receipt.model_dump(),
            "quote_to_answer_ms": round((time.time() - retained["started_at"]) * 1000),
            "splitfill": output["splitfill"],
            "cached_tokens": output["usage"]["prompt_tokens_details"]["cached_tokens"],
        }
        report_path = args.operation.with_suffix(".receipt.json")
        if report_path.exists():
            original = json.loads(report_path.read_text())
            if original.get("receipt") != report["receipt"]:
                raise RuntimeError("the replayed receipt differs from the original")
            report = original
        else:
            save(report_path, report)
        print(json.dumps(report), flush=True)


if __name__ == "__main__":
    main()
