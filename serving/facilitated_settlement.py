"""Anchor an exact EIP-3009 facilitator payment to a SplitFill vault read."""

import argparse
import hashlib
import json
import os
import sqlite3
import threading
import time
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx
from eth_abi import decode, encode
from eth_account import Account
from eth_account.messages import encode_typed_data
from eth_account.signers.local import LocalAccount
from eth_utils import keccak, to_checksum_address
from splitfill.publish import (
    MAX_ATTESTATION_SECONDS,
    pool_id_from_hash as publish_pool_id,
    publish_typed_data,
)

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
REGISTER = "register(bytes32,bytes32,string,string)"
START_EPOCH = "startEpoch(bytes32)"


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
    # Exact fee in token base units for publishing a new pool. None turns publishing off.
    publish_fee: int | None = None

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


@dataclass(frozen=True)
class Publication:
    """A paid request to register and open a new pool.

    Kind "publish" pays the fee alone. Kind "publish_read" pays C + fee in one transfer:
    the fee stays with the operator and the read is recorded in the vault for C, as reader 1.
    """

    request: dict
    payer: str
    nonce: str
    amount: int
    valid_before: int
    pool: str
    content_hash: str
    model: str
    uri: str
    # The prefill price C of the founder's read, for kind "publish_read". None for "publish".
    read_cost: int | None = None

    @property
    def key(self) -> str:
        return f"{self.payer}/{self.nonce}"

    @property
    def fingerprint(self) -> str:
        return hashlib.sha256(
            json.dumps(self.request, sort_keys=True).encode()
        ).hexdigest()

    @classmethod
    def parse(
        cls, body: dict, settings: Settings, operator: str, now: int
    ) -> "Publication":
        if settings.publish_fee is None:
            raise ValueError("publishing is turned off")
        terms = body["paymentRequirements"]
        payload = body["paymentPayload"]
        auth = payload["payload"]["authorization"]
        metadata = terms["extra"]["splitfill"]
        content_hash = hex_bytes(metadata["contentHash"], 32).lower()
        model = metadata["model"]
        if not isinstance(model, str) or not 0 < len(model) <= 128:
            raise ValueError("invalid model")
        pool = hex_bytes(metadata["poolId"], 32).lower()
        amount = decimal(auth["value"], 128)
        kind = metadata.get("kind")
        read_cost = None
        if kind == "publish_read":
            # One payment for the fee and the first read. Both parts must be exact.
            read_cost = decimal(metadata["cost"], 128)
            if (
                read_cost != settings.cost
                or decimal(metadata["fee"], 128) != settings.publish_fee
                or metadata["vault"].lower() != settings.vault.lower()
            ):
                raise ValueError("payment terms do not match the read cost and fee")
        expected = settings.publish_fee + (read_cost or 0)
        if (
            body["x402Version"] != 2
            or payload["x402Version"] != 2
            or payload["accepted"] != terms
            or kind not in ("publish", "publish_read")
            or pool != publish_pool_id(model, content_hash)
            or terms["scheme"] != "exact"
            or terms["network"] != settings.network
            or terms["extra"].get("assetTransferMethod", "eip3009") != "eip3009"
            or terms["asset"].lower() != settings.asset.lower()
            or terms["payTo"].lower() != operator.lower()
            or auth["to"].lower() != operator.lower()
            or amount != decimal(terms["amount"], 128)
            or amount != expected
        ):
            raise ValueError("payment terms do not match the publish fee")
        hex_bytes(payload["payload"]["signature"], 65)
        valid_after = decimal(auth["validAfter"], 64)
        valid_before = decimal(auth["validBefore"], 64)
        if not 0 < valid_before - valid_after <= 120:
            raise ValueError("unsupported authorization time window")
        payer = hex_bytes(auth["from"], 20).lower()
        uri = body["uri"]
        if (
            not isinstance(uri, str)
            or len(uri) > 512
            or not uri.startswith(("https://", "http://127.0.0.1"))
        ):
            raise ValueError("invalid document URI")
        attestation = body["attestation"]
        expires_at = attestation["expiresAt"]
        if (
            hex_bytes(attestation["publisher"], 20).lower() != payer
            or hex_bytes(attestation["contentHash"], 32).lower() != content_hash
            or type(expires_at) is not int
            or not now < expires_at <= now + MAX_ATTESTATION_SECONDS
        ):
            raise ValueError("the attestation does not match the payer and document")
        signer = Account.recover_message(
            encode_typed_data(
                full_message=publish_typed_data(
                    settings.chain_id, content_hash, payer, expires_at
                )
            ),
            signature=hex_bytes(attestation["signature"], 65),
        )
        if signer.lower() != payer:
            raise ValueError("the attestation is not signed by the payer")
        return cls(
            {
                "x402Version": 2,
                "paymentPayload": payload,
                "paymentRequirements": terms,
            },
            payer,
            hex_bytes(auth["nonce"], 32).lower(),
            amount,
            valid_before,
            pool,
            content_hash,
            model,
            uri,
            read_cost,
        )

    def founder_read(self, epoch: int) -> Payment:
        """The founder's read as reader 1. It shares the publish journal row and key."""
        return Payment(
            self.request,
            self.payer,
            self.nonce,
            self.amount,
            self.valid_before,
            1,
            self.pool,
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
        # Operator transactions that are not vault anchors: pool registration and epochs.
        self.journal.execute("""
            CREATE TABLE IF NOT EXISTS operator_transactions (
                key TEXT NOT NULL,
                step TEXT NOT NULL,
                tx TEXT NOT NULL,
                raw TEXT NOT NULL,
                nonce INTEGER NOT NULL UNIQUE,
                PRIMARY KEY (key, step)
            )
        """)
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

    def provider(self, route: str, payment: "Payment | Publication") -> dict:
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

    def operation(
        self, payment: "Payment | Publication", create: bool
    ) -> sqlite3.Row | None:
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
        self, payment: "Payment | Publication", row: sqlite3.Row, safe: int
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

    def matches(self, receipt: dict, payment: "Payment | Publication") -> bool:
        return matches_payment_receipt(
            receipt,
            self.settings.asset,
            self.signer.address,
            payment.payer,
            payment.nonce,
            payment.amount,
        )

    def used(self, payment: "Payment | Publication") -> bool:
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
        tx, raw, nonce = self.sign_operator(vault, data)
        self.journal.execute(
            "UPDATE operations SET anchor_tx=?, anchor_raw=?, anchor_nonce=? WHERE key=?",
            (tx, raw, nonce, payment.key),
        )

    def sign_operator(self, target: str, data: str) -> tuple[str, str, int]:
        """Sign one operator transaction at the next nonce no retained transaction holds."""
        to = to_checksum_address(target)
        gas = numeric(
            self.rpc(
                "eth_estimateGas",
                [{"from": self.signer.address, "to": to, "data": data}],
            )
        )
        nonce = numeric(
            self.rpc("eth_getTransactionCount", [self.signer.address, "pending"])
        )
        reserved = self.journal.execute(
            "SELECT 1 FROM operations WHERE anchor_nonce = ? "
            "UNION SELECT 1 FROM operator_transactions WHERE nonce = ?",
            (nonce, nonce),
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
                "to": to,
                "data": data,
                "gas": gas + gas // 5,
                "value": 0,
                "maxPriorityFeePerGas": priority,
                "maxFeePerGas": base_fee * 2 + priority,
            }
        )
        return "0x" + signed.hash.hex(), "0x" + signed.raw_transaction.hex(), nonce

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

    def operator_call(
        self, key: str, step: str, target: str, data: str, safe: int
    ) -> str | None:
        """Send one journaled operator transaction. Returns its hash once confirmed."""
        row = self.journal.execute(
            "SELECT * FROM operator_transactions WHERE key=? AND step=?", (key, step)
        ).fetchone()
        if row is None:
            tx, raw, nonce = self.sign_operator(target, data)
            self.journal.execute(
                "INSERT INTO operator_transactions(key,step,tx,raw,nonce) VALUES(?,?,?,?,?)",
                (key, step, tx, raw, nonce),
            )
        else:
            tx, raw = row["tx"], row["raw"]
        receipt = self.rpc("eth_getTransactionReceipt", [tx])
        if receipt is None:
            try:
                if self.rpc("eth_sendRawTransaction", [raw]) != tx:
                    raise Unavailable("RPC returned a different transaction hash")
            except Unavailable:
                # A timeout or already-known result is reconciled through the same hash.
                pass
            receipt = self.rpc("eth_getTransactionReceipt", [tx])
            safe = numeric(self.head(self.confirmed_tag)["number"])
        if receipt is None or numeric(receipt["blockNumber"]) > safe:
            return None
        if receipt.get("transactionHash", "").lower() != tx.lower():
            raise Unavailable("operator receipt hash does not match")
        if receipt.get("status") != "0x1":
            # Reverted, for example because the operator registered the pool by hand.
            # Forget it, so the next call reads the registry again.
            self.journal.execute(
                "DELETE FROM operator_transactions WHERE key=? AND step=?", (key, step)
            )
            return None
        return tx

    def registry_entry(self, pool: str) -> tuple:
        return self.read_contract(
            self.registry,
            "pools(bytes32)",
            ["bytes32"],
            [bytes.fromhex(pool[2:])],
            ["bytes32", "string", "string", "uint256", "bool"],
        )

    def journaled(self, key: str, step: str) -> bool:
        return (
            self.journal.execute(
                "SELECT 1 FROM operator_transactions WHERE key=? AND step=?",
                (key, step),
            ).fetchone()
            is not None
        )

    def open_pool(self, publication: Publication, safe: int) -> dict | None:
        """Register the document and start its first epoch, skipping what is done."""
        pool = bytes.fromhex(publication.pool[2:])
        result = {}
        content, _uri, model, _epoch, _active = self.registry_entry(publication.pool)
        if content == bytes(32) or self.journaled(publication.key, "register"):
            data = calldata(
                REGISTER,
                ["bytes32", "bytes32", "string", "string"],
                [
                    pool,
                    bytes.fromhex(publication.content_hash[2:]),
                    publication.uri,
                    publication.model,
                ],
            )
            tx = self.operator_call(
                publication.key, "register", self.registry, data, safe
            )
            if tx is None:
                return None
            result["registerTransaction"] = tx
            content, _uri, model, _epoch, _active = self.registry_entry(
                publication.pool
            )
        if content.hex() != publication.content_hash[2:] or model != publication.model:
            raise Unavailable("registry entry does not match the published document")
        _, _, _, epoch, active = self.registry_entry(publication.pool)
        if not active or self.journaled(publication.key, "start"):
            data = calldata(START_EPOCH, ["bytes32"], [pool])
            tx = self.operator_call(publication.key, "start", self.registry, data, safe)
            if tx is None:
                return None
            result["epochTransaction"] = tx
            _, _, _, epoch, active = self.registry_entry(publication.pool)
        if not active:
            return None
        result["epoch"] = epoch
        return result

    def reader_one_free(self, pool: str, epoch: int) -> bool:
        epoch_state = self.read_contract(
            self.settings.vault,
            "epochs(bytes32,uint256)",
            ["bytes32", "uint256"],
            [bytes.fromhex(pool[2:]), epoch],
            ["uint128", "uint64", "uint64", "uint256", "uint256", "bool"],
        )
        return epoch_state[1] == 0

    def publish(self, publication: Publication) -> dict:
        """Settle the payment, register and open the pool, then for kind publish_read
        record the founder's read. Safe to call again: each step resumes from the journal."""
        existing = self.operation(publication, False)
        if existing is None:
            if publication.read_cost is not None:
                # One payment only creates a fresh pool. If the document is already
                # registered, refuse before anything is charged.
                content = self.registry_entry(publication.pool)[0]
                if content != bytes(32):
                    return {"success": False, "settlementStatus": "exists"}
            response = self.provider("verify", publication)
            if (
                response.get("isValid") is not True
                or response.get("payer", "").lower() != publication.payer
            ):
                return {"success": False, "settlementStatus": "rejected"}
            # Persist before crossing the public settlement write boundary.
            existing = self.operation(publication, True)
            try:
                self.provider("settle", publication)
            except Unavailable:
                pass
        safe = self.head(self.confirmed_tag)
        height = numeric(safe["number"])
        transfer, caught_up = self.payment_transaction(publication, existing, height)
        if not transfer:
            if (
                caught_up
                and numeric(safe["timestamp"]) >= publication.valid_before
                and not self.used(publication)
            ):
                return {"success": False, "settlementStatus": "expired_unpaid"}
            return {"success": False, "settlementStatus": "pending"}
        opened = self.open_pool(publication, height)
        if opened is None:
            return {"success": False, "settlementStatus": "pending"}
        if publication.read_cost is not None:
            read = publication.founder_read(opened["epoch"])
            row = self.operation(read, False)
            if (
                row is not None
                and row["anchor_raw"] is None
                and not self.reader_one_free(read.pool, read.epoch)
            ):
                # Someone else was recorded as reader 1 between registration and this
                # record. Nothing here can undo the transfer. See docs/publish-documents.md.
                return {"success": False, "settlementStatus": "pending"}
            vault_tx = self.anchor(read, transfer, height)
            if vault_tx is None:
                return {"success": False, "settlementStatus": "pending"}
            opened["vaultTransaction"] = vault_tx
            opened["index"] = 1
            opened["readCost"] = str(publication.read_cost)
            opened["publishFee"] = str(self.settings.publish_fee)
        return {
            "success": True,
            "network": self.settings.network,
            "payer": publication.payer,
            "amount": str(publication.amount),
            "transaction": transfer,
            **opened,
        }

    def close(self) -> None:
        self.journal.close()
        self.http.close()

    def server(self, port: int) -> ThreadingHTTPServer:
        worker = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                if self.path not in ("/verify", "/settle", "/reconcile", "/publish"):
                    self.send_error(404)
                    return
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                    if not 0 < length <= 32_768:
                        raise ValueError("invalid payload length")
                    request = json.loads(self.rfile.read(length))
                    if self.path == "/publish":
                        self.publish(request)
                        return
                    payment = Payment.parse(
                        request,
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
                self.reply(status, body)

            def publish(self, request: object) -> None:
                try:
                    if not isinstance(request, dict):
                        raise ValueError("expected a JSON object")
                    publication = Publication.parse(
                        request,
                        worker.settings,
                        worker.signer.address,
                        int(time.time()),
                    )
                    with worker.lock:
                        body, status = worker.publish(publication), 200
                except Unavailable:
                    body, status = {"error": "settlement state unavailable"}, 503
                except ValueError as error:
                    # The attestation and terms are checked before any fee or gas.
                    body, status = {"error": str(error)}, 400
                except (AttributeError, KeyError, TypeError):
                    body, status = {"error": "invalid publish request"}, 400
                self.reply(status, body)

            def reply(self, status: int, body: dict) -> None:
                payload = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        return ThreadingHTTPServer(("127.0.0.1", port), Handler)


def publish_fee() -> int | None:
    """The publish fee when SPLITFILL_PUBLISH_ENABLED is true. The gateway reads the same."""
    if os.getenv("SPLITFILL_PUBLISH_ENABLED", "false") != "true":
        return None
    fee = int(os.getenv("SPLITFILL_PUBLISH_FEE", "10000"))
    if fee <= 0:
        raise SystemExit("SPLITFILL_PUBLISH_FEE must be positive")
    return fee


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
        publish_fee(),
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
