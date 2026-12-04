"""Loopback Anvil facilitator for SplitFill's atomic vault settlement."""

import json
import re
import subprocess
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Event

RECORD = (
    "recordAuthorizedRead(bytes32,uint256,address,uint128,uint64,"
    "(uint256,uint256,bytes32,uint8,bytes32,bytes32))"
)


def hex_bytes(value: object, size: int) -> str:
    if not isinstance(value, str) or not re.fullmatch(
        rf"0x[0-9a-fA-F]{{{size * 2}}}", value
    ):
        raise ValueError("invalid hexadecimal value")
    return value


def decimal(value: object, bits: int) -> int:
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{1,78}", value):
        raise ValueError("invalid unsigned integer")
    number = int(value)
    if number >= 2**bits:
        raise ValueError("integer exceeds field size")
    return number


@dataclass(frozen=True)
class LocalFacilitator:
    rpc: str
    operator: str
    token: str
    vault: str
    pool: str | None
    cost: int
    drop_index: int | None = None
    interrupt_index: int | None = None

    def command(self, kind: str, request: dict) -> tuple[list[str], str, str, int]:
        payment = request["paymentPayload"]
        terms = request["paymentRequirements"]
        if request["x402Version"] != 2 or payment["x402Version"] != 2:
            raise ValueError("expected x402 v2")
        if terms != payment["accepted"] or (terms["scheme"], terms["network"]) != (
            "exact",
            "eip155:31337",
        ):
            raise ValueError("unexpected payment terms")
        metadata = terms["extra"]["splitfill"]
        pool = hex_bytes(metadata["poolId"], 32)
        epoch = metadata["epoch"]
        if type(epoch) is not int or not 0 < epoch < 2**64:
            raise ValueError("invalid pool epoch")
        if (
            terms["asset"].lower() != self.token.lower()
            or terms["payTo"].lower() != self.operator.lower()
            or metadata["vault"].lower() != self.vault.lower()
            or (self.pool is not None and pool != self.pool)
            or decimal(metadata["cost"], 128) != self.cost
        ):
            raise ValueError("unexpected pool configuration")
        index = decimal(metadata["index"], 64)
        if index == 0:
            raise ValueError("invalid reader index")
        amount = decimal(terms["amount"], 128)
        auth = payment["payload"]["authorization"]
        if (
            auth["to"].lower() != self.operator.lower()
            or amount != decimal(auth["value"], 128)
            or amount != (self.cost + index - 1) // index
        ):
            raise ValueError("authorization terms do not match")
        payer = hex_bytes(auth["from"], 20)
        nonce = hex_bytes(auth["nonce"], 32)
        valid_after = decimal(auth["validAfter"], 256)
        valid_before = decimal(auth["validBefore"], 256)
        signature = hex_bytes(payment["payload"]["signature"], 65)
        v = int(signature[-2:], 16)
        if v not in (27, 28):
            raise ValueError("invalid recovery identifier")
        args = [
            "cast",
            kind,
            self.vault,
            RECORD,
            pool,
            str(epoch),
            payer,
            str(self.cost),
            str(index),
            f"({valid_after},{valid_before},{nonce},{v},{signature[:66]},0x{signature[66:130]})",
            "--from",
            self.operator,
            "--rpc-url",
            self.rpc,
        ]
        if kind == "send":
            args.extend(["--unlocked", "--json"])
        return args, payer, str(amount), index

    def handler(self) -> type[BaseHTTPRequestHandler]:
        facilitator = self
        interrupted = Event()

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                if self.path not in ("/verify", "/settle"):
                    self.send_error(404)
                    return
                settle = self.path == "/settle"
                try:
                    size = int(self.headers.get("Content-Length", "0"))
                    if not 0 < size <= 32_768:
                        raise ValueError("invalid request size")
                    request = json.loads(self.rfile.read(size))
                    args, payer, amount, index = facilitator.command(
                        "send" if settle else "call", request
                    )
                    if (
                        settle
                        and index == facilitator.interrupt_index
                        and not interrupted.is_set()
                    ):
                        interrupted.set()
                        self.send_error(503)
                        return
                    result = subprocess.run(
                        args, capture_output=True, text=True, timeout=20
                    )
                    if result.returncode:
                        raise ValueError("contract rejected the authorization")
                    if settle:
                        receipt = json.loads(result.stdout)
                        if receipt["status"] != "0x1":
                            raise ValueError("transaction reverted")
                        if index == facilitator.drop_index:
                            # Exercise lost facilitator response after a mined transaction.
                            self.send_error(503)
                            return
                        self.reply(
                            {
                                "success": True,
                                "payer": payer,
                                "amount": amount,
                                "network": "eip155:31337",
                                "transaction": receipt["transactionHash"],
                            }
                        )
                    else:
                        self.reply({"isValid": True, "payer": payer})
                except (
                    ValueError,
                    KeyError,
                    TypeError,
                    AttributeError,
                    subprocess.TimeoutExpired,
                ):
                    self.reply(
                        {"success": False, "errorReason": "settlement_unconfirmed"}
                        if settle
                        else {
                            "isValid": False,
                            "invalidReason": "authorization_rejected",
                        }
                    )

            def reply(self, result: dict) -> None:
                body = json.dumps(result).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args: object) -> None:
                pass

        return Handler

    def server(self) -> ThreadingHTTPServer:
        return ThreadingHTTPServer(("127.0.0.1", 0), self.handler())
