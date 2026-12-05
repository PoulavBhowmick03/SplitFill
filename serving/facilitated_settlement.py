"""Anchor an exact EIP-3009 facilitator payment to a SplitFill vault read."""

import argparse
import hashlib
import json
import os
import sqlite3
import threading
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx
from eth_abi import decode, encode
from eth_account import Account
from eth_account.signers.local import LocalAccount
from eth_utils import keccak, to_checksum_address

from .local_facilitator import decimal, hex_bytes

BASE_SEPOLIA_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"
RECORD = "recordFacilitatedRead(bytes32,uint256,address,uint128,uint64,bytes32,bytes32)"
USED = "0x" + keccak(text="AuthorizationUsed(address,bytes32)").hex()
TRANSFER = "0x" + keccak(text="Transfer(address,address,uint256)").hex()
RECORDED = (
    "0x" + keccak(text="FacilitatedPaymentRecorded(bytes32,address,bytes32)").hex()
)
# The public Base Sepolia RPC rejects eth_getLogs ranges above 200 blocks.
TOPIC_RANGE = 200


class Unavailable(RuntimeError):
    """An authoritative read or write result is unavailable."""


def address_topic(address: str) -> str:
    return "0x" + address[2:].lower().rjust(64, "0")


def calldata(signature: str, types: list[str], values: list) -> str:
    return "0x" + (keccak(text=signature)[:4] + encode(types, values)).hex()


def numeric(value: object) -> int:
    if not isinstance(value, str) or not value.startswith("0x"):
        raise Unavailable("RPC omitted a hex quantity")
    return int(value, 16)


@dataclass(frozen=True)
class Settings:
    rpc: str
    provider: str
    chain_id: int
    asset: str
    vault: str
    pool: str | None
    cost: int
    # Block tag a payment must reach before the bridge writes the vault record.
    # None keeps the default: "safe" on Base Sepolia, "latest" elsewhere.
    confirmed: str | None = None

    @property
    def network(self) -> str:
        return f"eip155:{self.chain_id}"


@dataclass(frozen=True)
class Payment:
    request: dict
    payer: str
    nonce: str
    amount: int
    valid_before: int
    index: int
    pool: str
    epoch: int

    @property
    def key(self) -> str:
        return f"{self.payer}/{self.nonce}"

    @property
    def fingerprint(self) -> str:
        return hashlib.sha256(
            json.dumps(self.request, sort_keys=True).encode()
        ).hexdigest()

    @classmethod
    def parse(cls, request: dict, settings: Settings, operator: str) -> "Payment":
        terms = request["paymentRequirements"]
        payload = request["paymentPayload"]
        auth = payload["payload"]["authorization"]
        metadata = terms["extra"]["splitfill"]
        pool = hex_bytes(metadata["poolId"], 32).lower()
        epoch = metadata["epoch"]
        if type(epoch) is not int or not 0 < epoch < 2**64:
            raise ValueError("invalid pool epoch")
        index = decimal(metadata["index"], 64)
        amount = decimal(auth["value"], 128)
        if (
            request["x402Version"] != 2
            or payload["x402Version"] != 2
            or payload["accepted"] != terms
            or terms["scheme"] != "exact"
            or terms["network"] != settings.network
            or terms["extra"].get("assetTransferMethod", "eip3009") != "eip3009"
            or terms["asset"].lower() != settings.asset.lower()
            or terms["payTo"].lower() != operator.lower()
            or auth["to"].lower() != operator.lower()
            or (settings.pool is not None and pool != settings.pool.lower())
            or metadata["vault"].lower() != settings.vault.lower()
            or decimal(metadata["cost"], 128) != settings.cost
            or not index
            or amount != decimal(terms["amount"], 128)
            or amount != (settings.cost + index - 1) // index
        ):
            raise ValueError("payment terms do not match the operator's pool")
        hex_bytes(payload["payload"]["signature"], 65)
        valid_after = decimal(auth["validAfter"], 64)
        valid_before = decimal(auth["validBefore"], 64)
        if not 0 < valid_before - valid_after <= 120:
            raise ValueError("unsupported authorization time window")
        return cls(
            request,
            hex_bytes(auth["from"], 20).lower(),
            hex_bytes(auth["nonce"], 32).lower(),
            amount,
            valid_before,
            index,
            pool,
            epoch,
        )


def matches_payment_receipt(
    receipt: dict, asset: str, operator: str, payer: str, nonce: str, amount: int
) -> bool:
    if receipt.get("status") != "0x1":
        return False
    logs = receipt.get("logs", [])
    auth_topics = [USED, address_topic(payer), nonce.lower()]
    transfer_topics = [TRANSFER, address_topic(payer), address_topic(operator)]
    # Circle USDC emits AuthorizationUsed immediately before the ERC-20 Transfer.
    # Require a unique adjacent pair so an unrelated transfer in the same tx cannot be linked.
    return (
        sum(
            first.get("address", "").lower()
            == second.get("address", "").lower()
            == asset.lower()
            and [topic.lower() for topic in first.get("topics", [])] == auth_topics
            and [topic.lower() for topic in second.get("topics", [])] == transfer_topics
            and first.get("removed", False) is False
            and second.get("removed", False) is False
            and second.get("data", "").lower() == f"0x{amount:064x}"
            for first, second in zip(logs, logs[1:])
        )
        == 1
    )


class Settlement:
    """One signer with a durable journal for both kinds of broadcast."""

    def __init__(self, settings: Settings, signer: LocalAccount, journal: Path) -> None:
        self.settings = settings
        self.signer = signer
        self.http = httpx.Client(timeout=8, trust_env=False)
        self.journal = sqlite3.connect(
            journal, isolation_level=None, check_same_thread=False
        )
        self.journal.row_factory = sqlite3.Row
        self.journal.execute("PRAGMA journal_mode=WAL")
        self.journal.execute("PRAGMA synchronous=FULL")
        self.journal.execute("""
            CREATE TABLE IF NOT EXISTS operations (
                key TEXT PRIMARY KEY,
                fingerprint TEXT NOT NULL,
                scan_from INTEGER NOT NULL,
                payment_tx TEXT,
                anchor_tx TEXT,
                anchor_raw TEXT
            )
        """)
        fields = {
            row["name"] for row in self.journal.execute("PRAGMA table_info(operations)")
        }
        if "anchor_nonce" not in fields:
            self.journal.execute(
                "ALTER TABLE operations ADD COLUMN anchor_nonce INTEGER"
            )
        self.journal.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS distinct_anchor_nonce ON operations(anchor_nonce)"
        )
        self.journal.execute(
            "CREATE TABLE IF NOT EXISTS config (fingerprint TEXT PRIMARY KEY)"
        )
        identity = json.dumps(
            [
                settings.chain_id,
                settings.asset,
                settings.vault,
                settings.pool,
                settings.cost,
                signer.address,
            ],
            sort_keys=True,
        )
        self.journal.execute(
            "INSERT OR IGNORE INTO config SELECT ? WHERE NOT EXISTS (SELECT 1 FROM config)",
            (identity,),
        )
        if (
            self.journal.execute("SELECT fingerprint FROM config").fetchone()[0]
            != identity
        ):
            raise ValueError("journal configuration does not match operator and pool")
        if numeric(self.rpc("eth_chainId", [])) != settings.chain_id:
            raise ValueError("configured RPC is on a different chain")
        operator = self.read_contract(
            settings.vault, "OPERATOR()", [], [], ["address"]
        )[0]
        asset = self.read_contract(settings.vault, "token()", [], [], ["address"])[0]
        if (
            operator.lower() != signer.address.lower()
            or asset.lower() != settings.asset.lower()
        ):
            raise ValueError(
                "vault operator or token does not match the bridge configuration"
            )
        self.registry = self.read_contract(
            settings.vault, "registry()", [], [], ["address"]
        )[0]
        self.lock = threading.Lock()

    def rpc(self, method: str, params: list):
        try:
            response = self.http.post(
                self.settings.rpc,
                json={
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": method,
                    "params": params,
                },
            )
            response.raise_for_status()
            return response.json()["result"]
        except (httpx.HTTPError, KeyError, ValueError) as error:
            raise Unavailable(f"{method} unavailable") from error

    def read_contract(
        self,
        target: str,
        signature: str,
        types: list[str],
        values: list,
        outputs: list[str],
        tag: str = "latest",
    ) -> tuple:
        raw = self.rpc(
            "eth_call",
            [{"to": target, "data": calldata(signature, types, values)}, tag],
        )
        if not isinstance(raw, str) or not raw.startswith("0x"):
            raise Unavailable("expected encoded contract return data")
        return decode(outputs, bytes.fromhex(raw[2:]))

    def head(self, tag: str) -> dict:
        block = self.rpc("eth_getBlockByNumber", [tag, False])
        if not isinstance(block, dict):
            raise Unavailable(f"{tag} block is unavailable")
        return block

    @property
    def confirmed_tag(self) -> str:
        if self.settings.confirmed:
            return self.settings.confirmed
        return "safe" if self.settings.chain_id == 84532 else "latest"

    def provider(self, route: str, payment: Payment) -> dict:
        try:
            response = self.http.post(
                self.settings.provider.rstrip("/") + "/" + route, json=payment.request
            )
            response.raise_for_status()
            result = response.json()
            if not isinstance(result, dict):
                raise ValueError("expected facilitator response")
            return result
        except (httpx.HTTPError, ValueError) as error:
            raise Unavailable(f"facilitator {route} unavailable") from error

    def verify(self, payment: Payment) -> bool:
        pool = bytes.fromhex(payment.pool[2:])
        (active,) = self.read_contract(
            self.registry,
            "isActive(bytes32,uint256)",
            ["bytes32", "uint256"],
            [pool, payment.epoch],
            ["bool"],
        )
        epoch = self.read_contract(
            self.settings.vault,
            "epochs(bytes32,uint256)",
            ["bytes32", "uint256"],
            [pool, payment.epoch],
            ["uint128", "uint64", "uint64", "uint256", "uint256", "bool"],
        )
        reader, _ = self.read_contract(
            self.settings.vault,
            "reads(bytes32,uint256,address)",
            ["bytes32", "uint256", "address"],
            [pool, payment.epoch, payment.payer],
            ["uint64", "uint128"],
        )
        if (
            not active
            or epoch[1] + 1 != payment.index
            or reader
            or (epoch[1] and epoch[0] != self.settings.cost)
        ):
            return False
        if payment.index > 1:
            (allowance,) = self.read_contract(
                self.settings.asset,
                "allowance(address,address)",
                ["address", "address"],
                [self.signer.address, self.settings.vault],
                ["uint256"],
            )
            if allowance < payment.amount:
                return False
        response = self.provider("verify", payment)
        return (
            response.get("isValid") is True
            and response.get("payer", "").lower() == payment.payer
        )

    def operation(self, payment: Payment, create: bool) -> sqlite3.Row | None:
        row = self.journal.execute(
            "SELECT * FROM operations WHERE key = ?", (payment.key,)
        ).fetchone()
        if row is None and create:
            head = self.head("latest")
            number = numeric(head["number"])
            self.journal.execute(
                "INSERT INTO operations(key,fingerprint,scan_from) VALUES(?,?,?)",
                (payment.key, payment.fingerprint, max(0, number - 64)),
            )
            return self.operation(payment, False)
        if row is not None and row["fingerprint"] != payment.fingerprint:
            raise ValueError("authorization is bound to different payment terms")
        return row

    def payment_transaction(
        self, payment: Payment, row: sqlite3.Row, safe: int
    ) -> tuple[str | None, bool]:
        if tx := row["payment_tx"]:
            receipt = self.rpc("eth_getTransactionReceipt", [tx])
            if receipt is None or numeric(receipt["blockNumber"]) > safe:
                raise Unavailable("retained payment receipt is unavailable")
            if not self.matches(receipt, payment):
                raise Unavailable("retained payment receipt no longer matches")
            return tx, True
        first = row["scan_from"]
        if first > safe:
            return None, True
        last = min(safe, first + TOPIC_RANGE - 1)
        logs = self.rpc(
            "eth_getLogs",
            [
                {
                    "fromBlock": hex(first),
                    "toBlock": hex(last),
                    "address": self.settings.asset,
                    "topics": [USED, address_topic(payment.payer), payment.nonce],
                }
            ],
        )
        if not isinstance(logs, list) or len(logs) > 1:
            raise Unavailable("could not identify a unique token authorization")
        if logs:
            tx = hex_bytes(logs[0]["transactionHash"], 32)
            receipt = self.rpc("eth_getTransactionReceipt", [tx])
            if (
                receipt is None
                or numeric(receipt["blockNumber"]) > safe
                or receipt.get("transactionHash", "").lower() != tx.lower()
                or not self.matches(receipt, payment)
            ):
                raise Unavailable(
                    "authorization exists without a matching transfer receipt"
                )
            self.journal.execute(
                "UPDATE operations SET payment_tx=? WHERE key=?", (tx, payment.key)
            )
            return tx, True
        self.journal.execute(
            "UPDATE operations SET scan_from=? WHERE key=?", (last + 1, payment.key)
        )
        return None, last == safe

    def matches(self, receipt: dict, payment: Payment) -> bool:
        return matches_payment_receipt(
            receipt,
            self.settings.asset,
            self.signer.address,
            payment.payer,
            payment.nonce,
            payment.amount,
        )

    def used(self, payment: Payment) -> bool:
        (used,) = self.read_contract(
            self.settings.asset,
            "authorizationState(address,bytes32)",
            ["address", "bytes32"],
            [payment.payer, bytes.fromhex(payment.nonce[2:])],
            ["bool"],
            self.confirmed_tag,
        )
        return used

    def prepare_anchor(self, payment: Payment, external_tx: str) -> None:
        vault = to_checksum_address(self.settings.vault)
        data = calldata(
            RECORD,
            [
                "bytes32",
                "uint256",
                "address",
                "uint128",
                "uint64",
                "bytes32",
                "bytes32",
            ],
            [
                bytes.fromhex(payment.pool[2:]),
                payment.epoch,
                payment.payer,
                self.settings.cost,
                payment.index,
                bytes.fromhex(payment.nonce[2:]),
                bytes.fromhex(external_tx[2:]),
            ],
        )
        gas = numeric(
            self.rpc(
                "eth_estimateGas",
                [{"from": self.signer.address, "to": vault, "data": data}],
            )
        )
        nonce = numeric(
            self.rpc("eth_getTransactionCount", [self.signer.address, "pending"])
        )
        reserved = self.journal.execute(
            "SELECT 1 FROM operations WHERE anchor_nonce = ?", (nonce,)
        ).fetchone()
        if reserved is not None:
            raise Unavailable("operator nonce belongs to a retained settlement")
        priority = numeric(self.rpc("eth_maxPriorityFeePerGas", []))
        base_fee = numeric(self.head("latest")["baseFeePerGas"])
        signed = self.signer.sign_transaction(
            {
                "type": 2,
                "chainId": self.settings.chain_id,
                "nonce": nonce,
                "to": vault,
                "data": data,
                "gas": gas + gas // 5,
                "value": 0,
                "maxPriorityFeePerGas": priority,
                "maxFeePerGas": base_fee * 2 + priority,
            }
        )
        self.journal.execute(
            "UPDATE operations SET anchor_tx=?, anchor_raw=?, anchor_nonce=? WHERE key=?",
            (
                "0x" + signed.hash.hex(),
                "0x" + signed.raw_transaction.hex(),
                nonce,
                payment.key,
            ),
        )

    def anchor(self, payment: Payment, external_tx: str, safe: int) -> str | None:
        row = self.operation(payment, False)
        if row is None:
            raise Unavailable("missing journaled payment")
        if row["anchor_raw"] is None:
            self.prepare_anchor(payment, external_tx)
            row = self.operation(payment, False)
            if row is None:
                raise Unavailable("missing signed anchor")
        anchor_tx = row["anchor_tx"]
        receipt = self.rpc("eth_getTransactionReceipt", [anchor_tx])
        if receipt is None:
            try:
                submitted = self.rpc("eth_sendRawTransaction", [row["anchor_raw"]])
                if submitted != anchor_tx:
                    raise Unavailable("RPC returned a different anchor hash")
            except Unavailable:
                # A timeout or already-known result is reconciled through the same hash.
                pass
            receipt = self.rpc("eth_getTransactionReceipt", [anchor_tx])
            safe = numeric(self.head(self.confirmed_tag)["number"])
        if receipt is None or numeric(receipt["blockNumber"]) > safe:
            return None
        if receipt.get("transactionHash", "").lower() != anchor_tx.lower():
            raise Unavailable("anchor receipt hash does not match")
        if receipt.get("status") == "0x0":
            self.journal.execute(
                "UPDATE operations SET anchor_tx=NULL, anchor_raw=NULL, anchor_nonce=NULL WHERE key=?",
                (payment.key,),
            )
            return None
        expected = [
            RECORDED,
            external_tx.lower(),
            address_topic(payment.payer),
            payment.nonce,
        ]
        if receipt.get("status") != "0x1" or not any(
            log["address"].lower() == self.settings.vault.lower()
            and [topic.lower() for topic in log["topics"]] == expected
            and log.get("removed", False) is False
            for log in receipt.get("logs", [])
        ):
            raise Unavailable("vault receipt does not record the facilitator transfer")
        return anchor_tx

    def settle(self, payment: Payment, initiate: bool) -> dict:
        existing = self.operation(payment, False)
        if existing is None and initiate:
            if not self.verify(payment):
                return {"success": False, "settlementStatus": "pending"}
            # Persist before crossing the public settlement write boundary.
            existing = self.operation(payment, True)
            try:
                self.provider("settle", payment)
            except Unavailable:
                pass
        safe = self.head(self.confirmed_tag)
        height = numeric(safe["number"])
        if existing is not None:
            transfer, caught_up = self.payment_transaction(payment, existing, height)
            if transfer:
                anchor = self.anchor(payment, transfer, height)
                if anchor:
                    return {
                        "success": True,
                        "network": self.settings.network,
                        "payer": payment.payer,
                        "amount": str(payment.amount),
                        "transaction": transfer,
                        "vaultTransaction": anchor,
                    }
            elif (
                caught_up
                and numeric(safe["timestamp"]) >= payment.valid_before
                and not self.used(payment)
            ):
                return {"success": False, "settlementStatus": "expired_unpaid"}
        elif numeric(safe["timestamp"]) >= payment.valid_before and not self.used(
            payment
        ):
            # No settle call reached this bridge and the token confirms no consumed nonce.
            return {"success": False, "settlementStatus": "expired_unpaid"}
        return {"success": False, "settlementStatus": "pending"}

    def close(self) -> None:
        self.journal.close()
        self.http.close()

    def server(self, port: int) -> ThreadingHTTPServer:
        worker = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                if self.path not in ("/verify", "/settle", "/reconcile"):
                    self.send_error(404)
                    return
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                    if not 0 < length <= 32_768:
                        raise ValueError("invalid payload length")
                    payment = Payment.parse(
                        json.loads(self.rfile.read(length)),
                        worker.settings,
                        worker.signer.address,
                    )
                    with worker.lock:
                        if self.path == "/verify":
                            body = {
                                "isValid": worker.verify(payment),
                                "payer": payment.payer,
                            }
                        else:
                            body = worker.settle(
                                payment, initiate=self.path == "/settle"
                            )
                    status = 200
                except Unavailable:
                    body, status = {"error": "settlement state unavailable"}, 503
                except (AttributeError, KeyError, TypeError, ValueError):
                    body, status = {"error": "invalid facilitator request"}, 400
                payload = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        return ThreadingHTTPServer(("127.0.0.1", port), Handler)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8081)
    args = parser.parse_args()
    keystore = Path(os.environ["SPLITFILL_OPERATOR_KEYSTORE"])
    password = Path(os.environ["SPLITFILL_OPERATOR_PASSWORD_FILE"])
    signer = Account.from_key(
        Account.decrypt(keystore.read_text(), password.read_text().splitlines()[0])
    )
    settings = Settings(
        os.environ["SPLITFILL_RPC_URL"],
        "https://x402.org/facilitator",
        84532,
        BASE_SEPOLIA_USDC,
        hex_bytes(os.environ["SPLITFILL_VAULT"], 20),
        hex_bytes(pool_id, 32) if (pool_id := os.getenv("SPLITFILL_POOL_ID")) else None,
        int(os.environ["SPLITFILL_PREFIX_COST"]),
        os.getenv("SPLITFILL_CONFIRMED_TAG") or None,
    )
    if settings.confirmed not in (None, "safe", "latest"):
        raise SystemExit("SPLITFILL_CONFIRMED_TAG must be safe or latest")
    settlement = Settlement(
        settings, signer, Path(os.environ["SPLITFILL_SETTLEMENT_JOURNAL"])
    )
    try:
        with settlement.server(args.port) as server:
            server.serve_forever()
    finally:
        settlement.close()


if __name__ == "__main__":
    main()
