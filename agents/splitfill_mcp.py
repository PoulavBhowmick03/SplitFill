"""SplitFill as an MCP server: find a gateway by ENS name, list pools, quote, buy.

Two transports, one tool set, no extra dependency (plain JSON-RPC 2.0):

  python agents/splitfill_mcp.py            stdio, for a local agent host
  python agents/splitfill_mcp.py --http 18105   POST /mcp on loopback, for a proxy

Read-only tools (find_gateway, list_pools, find_pool, quote) never touch a key.
The buy and read_or_create tools exist only when SPLITFILL_BUYER_KEYSTORE, SPLITFILL_BUYER_PASSWORD_FILE and
SPLITFILL_MCP_SESSION_CAP (USDC base units) are all set. It refuses any gateway
that is not an ENS name, so the payTo check always applies, and it never spends
more than the per-call max_amount or what is left of the session cap. The public
deployment sets none of these, so it is read-only.
"""

import argparse
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable

import httpx
from eth_account import Account
from splitfill import Client, PendingOperation, ReadRequest, SettlementUnknown
from splitfill import InLibrary, ReadAfterPublishFailed, canonical_document
from splitfill.client import ProtocolError
from splitfill.publish import content_hash
from splitfill.identity import (
    UNIVERSAL_RESOLVER_ADDRESS,
    EnsResolver,
    attach_name,
    policy_for,
)

SUPPORTED_VERSIONS = ("2025-06-18", "2025-03-26", "2024-11-05")
BASE_SEPOLIA_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"
BUY_WAIT_SECONDS = 90


class ToolError(Exception):
    """A tool failed for a reason the caller should see."""


class Refused(ToolError):
    """Nothing was signed, so nothing can have been spent."""


def looks_like_name(value: str) -> bool:
    return "://" not in value and "." in value


class Server:
    def __init__(
        self,
        env: dict[str, str] | None = None,
        resolver: Callable[[str], Any] | None = None,
        client_factory: Callable[[str], Client] = Client,
    ) -> None:
        self.env = dict(os.environ) if env is None else env
        self._resolver = resolver
        self._client_factory = client_factory
        self._spent = 0
        self._lock = threading.Lock()

    # ----- configuration -------------------------------------------------

    @property
    def can_buy(self) -> bool:
        return all(
            self.env.get(key)
            for key in (
                "SPLITFILL_BUYER_KEYSTORE",
                "SPLITFILL_BUYER_PASSWORD_FILE",
                "SPLITFILL_MCP_SESSION_CAP",
            )
        )

    def resolve(self, name: str) -> Any:
        if self._resolver is not None:
            return self._resolver(name)
        rpc = self.env.get("SPLITFILL_ENS_RPC_URL")
        if not rpc:
            raise ToolError(
                "SPLITFILL_ENS_RPC_URL is not set, so ENS names cannot be read"
            )
        return EnsResolver.from_rpc(
            rpc,
            universal_resolver=self.env.get(
                "SPLITFILL_ENS_UNIVERSAL_RESOLVER", UNIVERSAL_RESOLVER_ADDRESS
            ),
        ).resolve_gateway(name)

    def gateway_url(self, gateway: str) -> str:
        url = self.resolve(gateway).endpoint if looks_like_name(gateway) else gateway
        self.check_host(url)
        return url

    def check_host(self, url: str) -> None:
        """A public deployment must not be a proxy to arbitrary hosts, loopback included."""
        allowed = [
            host.strip().lower()
            for host in self.env.get("SPLITFILL_MCP_ALLOWED_GATEWAYS", "").split(",")
            if host.strip()
        ]
        if allowed and (httpx.URL(url).host or "").lower() not in allowed:
            raise ToolError("this server only talks to its configured gateway hosts")

    # ----- tools ---------------------------------------------------------

    def tools(self) -> list[dict]:
        gateway = {
            "type": "string",
            "description": "An ENS name such as splitfill.eth, or an https gateway URL.",
        }
        listed = [
            {
                "name": "find_gateway",
                "description": "Resolve an ENS name to its SplitFill gateway: endpoint, pay-to address, payment preferences and agent context, all read from the name's records.",
                "inputSchema": {
                    "type": "object",
                    "properties": {"name": {"type": "string"}},
                    "required": ["name"],
                },
            },
            {
                "name": "list_pools",
                "description": "List the public-document pools a gateway sells reads of. Reader counts are bucketed.",
                "inputSchema": {
                    "type": "object",
                    "properties": {"gateway": gateway, "model": {"type": "string"}},
                    "required": ["gateway"],
                },
            },
            {
                "name": "find_pool",
                "description": "Find the pool for a public document. Either give the text (hashed locally and looked up), or an EIP or ERC number with a section such as 'specification' or 'security'. Nothing is signed or paid.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "gateway": gateway,
                        "document": {"type": "string"},
                        "eip": {
                            "type": "integer",
                            "description": "EIP or ERC number, such as 7702 or 20.",
                        },
                        "section": {
                            "type": "string",
                            "description": "Section name or slug. Leave out to list them.",
                        },
                        "model": {"type": "string"},
                    },
                    "required": ["gateway"],
                },
            },
            {
                "name": "list_sections",
                "description": "List the section pools a gateway has for one EIP or ERC, in reading order, with each pool ID. Nothing is signed or paid.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "gateway": gateway,
                        "eip": {"type": "integer"},
                        "model": {"type": "string"},
                    },
                    "required": ["gateway", "eip"],
                },
            },
            {
                "name": "quote",
                "description": "Ask a gateway what a read costs now. Nothing is signed or paid. Returns the n-th reader price and the standalone prefix price.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "gateway": gateway,
                        "pool_id": {"type": "string"},
                        "model": {"type": "string"},
                        "question": {"type": "string"},
                    },
                    "required": ["gateway", "pool_id", "model", "question"],
                },
            },
        ]
        if self.can_buy:
            listed.append(
                {
                    "name": "buy",
                    "description": "Pay for one read and return the answer. The gateway must be an ENS name, and the quote must pay the address that name resolves to. Spends at most max_amount USDC base units, and never more than the session cap.",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "gateway": {
                                "type": "string",
                                "description": "An ENS name.",
                            },
                            "pool_id": {"type": "string"},
                            "model": {"type": "string"},
                            "question": {"type": "string"},
                            "max_amount": {"type": "integer", "minimum": 1},
                            "agent_name": {
                                "type": "string",
                                "description": "Optional ENS subname this buyer claims.",
                            },
                            "cite": {
                                "type": "boolean",
                                "description": "Ask the model to quote the lines it relied on. The gateway checks each quote against the document.",
                            },
                        },
                        "required": [
                            "gateway",
                            "pool_id",
                            "model",
                            "question",
                            "max_amount",
                        ],
                    },
                }
            )
            listed.append(
                {
                    "name": "read_or_create",
                    "description": "Ask one question about public text. If the gateway has no pool for it, sign that the text is public, pay the publish fee and read first at the full price C. When the gateway offers it, the fee and the read are one payment of C + fee. The fee is at most 10000 base units. The gateway must be an ENS name. Spends at most max_amount USDC base units in total, fee included, and never more than the session cap.",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "gateway": {
                                "type": "string",
                                "description": "An ENS name.",
                            },
                            "document": {
                                "type": "string",
                                "description": "Public text only, at most 16 KB. Never private or paywalled content.",
                            },
                            "model": {"type": "string"},
                            "question": {"type": "string"},
                            "max_amount": {"type": "integer", "minimum": 1},
                            "source": {
                                "type": "string",
                                "description": "Optional one-line note on where the text comes from.",
                            },
                        },
                        "required": [
                            "gateway",
                            "document",
                            "model",
                            "question",
                            "max_amount",
                        ],
                    },
                }
            )
        return listed

    def call(self, name: str, arguments: dict) -> dict:
        handlers = {
            "find_gateway": self._find_gateway,
            "list_pools": self._list_pools,
            "find_pool": self._find_pool,
            "list_sections": self._list_sections,
            "quote": self._quote,
            "buy": self._buy,
            "read_or_create": self._read_or_create,
        }
        spends = name in ("buy", "read_or_create")
        if name not in handlers or (spends and not self.can_buy):
            raise ToolError(f"unknown tool: {name}")
        return handlers[name](arguments)

    def _find_gateway(self, args: dict) -> dict:
        record = self.resolve(_text(args, "name"))
        return {
            "name": record.name,
            "endpoint": record.endpoint,
            "pay_to": record.pay_to,
            "agent_context": record.context,
            "payment_preferences": [
                item.model_dump() for item in record.payment_preferences
            ],
        }

    def _list_pools(self, args: dict) -> dict:
        with self._client_factory(self.gateway_url(_text(args, "gateway"))) as client:
            pools = client.pools(model=args.get("model"))
        return {"pools": [pool.model_dump() for pool in pools]}

    def _list_sections(self, args: dict) -> dict:
        eip = _number(args, "eip")
        model = args.get("model") if isinstance(args.get("model"), str) else None
        with self._client_factory(self.gateway_url(_text(args, "gateway"))) as client:
            pools = client.sections(eip, model=model)
        return {"eip": eip, "sections": [_section(pool) for pool in pools]}

    def _find_pool(self, args: dict) -> dict:
        if args.get("eip") is not None:
            if args.get("document") is not None:
                raise ToolError("give either document or eip, not both")
            return self._find_section(args)
        document = _text(args, "document")
        model = args.get("model") if isinstance(args.get("model"), str) else None
        with self._client_factory(self.gateway_url(_text(args, "gateway"))) as client:
            pool = client.find_pool(document, model=model)
        return {
            "content_hash": content_hash(canonical_document(document)),
            "pool": pool.model_dump() if pool else None,
            "next": "Buy a read of this pool."
            if pool
            else "No pool yet. Publishing it costs a fee, then you read first at the full price.",
        }

    def _find_section(self, args: dict) -> dict:
        eip = _number(args, "eip")
        model = args.get("model") if isinstance(args.get("model"), str) else None
        section = args.get("section")
        with self._client_factory(self.gateway_url(_text(args, "gateway"))) as client:
            pools = client.sections(eip, model=model)
            matches = (
                client.find_section(eip, section, model=model)
                if isinstance(section, str) and section.strip()
                else []
            )
        if not pools:
            return {
                "eip": eip,
                "matches": [],
                "next": "This gateway has no library pools for that number. Publish the "
                "text yourself with read_or_create, or try another gateway.",
            }
        return {
            "eip": eip,
            "matches": [_section(pool) for pool in matches],
            "sections": [] if matches else [_section(pool) for pool in pools],
            "next": "Quote or buy a read of the matching pool."
            if matches
            else "No section matched. Pick one from sections.",
        }

    def _quote(self, args: dict) -> dict:
        request = ReadRequest(
            pool_id=_text(args, "pool_id"),
            model=_text(args, "model"),
            question=_text(args, "question"),
            max_tokens=16,
        )
        with self._client_factory(self.gateway_url(_text(args, "gateway"))) as client:
            quote = client.quote(request)
        options = [
            {"network": option.network, "asset": option.asset, "payTo": option.payTo}
            for option in quote.challenge.accepts
        ]
        return {"offer": quote.comparison, "accepts": options}

    def _buy(self, args: dict) -> dict:
        return self._spend(args, self._pay)

    def _read_or_create(self, args: dict) -> dict:
        return self._spend(args, self._publish_and_read)

    def _spend(
        self, args: dict, pay: Callable[[str, dict, int], tuple[dict, int]]
    ) -> dict:
        """Reserve max_amount against the session cap, pay, release what was not spent."""
        name = _text(args, "gateway")
        if not looks_like_name(name):
            raise ToolError(
                "spending tools only accept an ENS name, so the payTo check can apply"
            )
        max_amount = args.get("max_amount")
        if (
            not isinstance(max_amount, int)
            or isinstance(max_amount, bool)
            or max_amount < 1
        ):
            raise ToolError("max_amount must be a positive integer")
        cap = int(self.env["SPLITFILL_MCP_SESSION_CAP"])
        with self._lock:
            if self._spent + max_amount > cap:
                raise ToolError(
                    f"max_amount {max_amount} exceeds the session cap ({cap - self._spent} left)"
                )
            self._spent += max_amount  # reserve first, release the unused part below
        spent = max_amount  # if the outcome is unknown, keep the reservation
        try:
            result, spent = pay(name, args, max_amount)
        except Refused:
            spent = 0
            raise
        finally:
            with self._lock:
                self._spent -= max_amount - spent
        result["session_cap_left"] = cap - self._spent
        return result

    def _policy(self, record: Any, max_amount: int) -> Any:
        return policy_for(
            record,
            chain_id=int(self.env.get("SPLITFILL_CHAIN_ID", "84532")),
            asset=self.env.get("SPLITFILL_USDC", BASE_SEPOLIA_USDC),
            max_amount=max_amount,
        )

    def _key(self) -> bytes:
        return Account.decrypt(
            Path(self.env["SPLITFILL_BUYER_KEYSTORE"]).read_text(),
            Path(self.env["SPLITFILL_BUYER_PASSWORD_FILE"]).read_text().splitlines()[0],
        )

    def _publish_and_read(
        self, name: str, args: dict, max_amount: int
    ) -> tuple[dict, int]:
        record = self.resolve(name)
        policy = self._policy(record, max_amount)
        document = _text(args, "document")
        model = _text(args, "model")
        question = _text(args, "question")
        source = args.get("source") if isinstance(args.get("source"), str) else None
        key = self._key()
        self.check_host(record.endpoint)
        with self._client_factory(record.endpoint) as client:
            try:
                result = client.read_or_create(
                    document,
                    model,
                    question,
                    policy,
                    key,
                    source=source,
                    max_tokens=16,
                    wait_seconds=BUY_WAIT_SECONDS,
                )
            except InLibrary as error:
                # Nothing was signed. Point at the library's section pools instead.
                return {
                    "in_library": error.library,
                    "sections": error.sections,
                    "spent": 0,
                    "answer": None,
                    "next": "This spec is in the operator's library. Buy a read of the "
                    "section you need with buy. Nothing was paid.",
                }, 0
            except ReadAfterPublishFailed as error:
                # The fee moved. Count it against the cap and say what happened.
                fee = error.publication.fee_signed
                return {
                    "pool_id": error.publication.pool_id,
                    "published": True,
                    "publish_fee": fee,
                    "read_paid": 0,
                    "spent": fee,
                    "answer": None,
                    "error": _safe(error),
                }, fee
            except ProtocolError as error:
                # Either nothing was signed, or the gateway refused the signed fee
                # before settlement, so no money moved.
                raise Refused(f"refused to pay: {error}") from error
            except SettlementUnknown as error:
                raise ToolError(f"{error}; the money may still be taken") from error
        result["receipt"] = result["receipt"].model_dump()
        return result, result["spent"]

    def _pay(self, name: str, args: dict, max_amount: int) -> tuple[dict, int]:
        record = self.resolve(name)
        policy = self._policy(record, max_amount)
        request = ReadRequest(
            pool_id=_text(args, "pool_id"),
            model=_text(args, "model"),
            question=_text(args, "question"),
            # Quoted lines need room. The gateway reserves 384 tokens for an answer.
            max_tokens=256 if args.get("cite") is True else 16,
            cite=args.get("cite") is True,
        )
        key = self._key()
        self.check_host(record.endpoint)
        with self._client_factory(record.endpoint) as client:
            quote = client.quote(request)
            try:
                signed = client.sign(quote, policy, key)
            except ProtocolError as error:
                raise Refused(f"refused to pay: {error}") from error
            if args.get("agent_name"):
                signed = attach_name(signed, str(args["agent_name"]))
            deadline = time.monotonic() + BUY_WAIT_SECONDS
            operation: PendingOperation | None = None
            while True:
                try:
                    outcome = (
                        client.resume(signed, operation)
                        if operation
                        else client.start(signed)
                    )
                except SettlementUnknown:
                    outcome = None
                if outcome is not None and not isinstance(outcome, PendingOperation):
                    output, receipt = outcome
                    break
                if isinstance(outcome, PendingOperation):
                    operation = outcome
                if time.monotonic() + 4 > deadline:
                    raise ToolError(
                        "payment is signed but the read has not settled yet; the money may still be taken"
                    )
                time.sleep(4)
        message = output["choices"][0]["message"]["content"]
        return (
            {
                "answer": message,
                "paid": signed.amount,
                "receipt": receipt.model_dump(),
                "splitfill": output.get("splitfill"),
            },
            signed.amount,
        )

    # ----- JSON-RPC ------------------------------------------------------

    def handle(self, message: Any) -> dict | None:
        if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
            return _error(None, -32600, "invalid request")
        ident = message.get("id")
        method = message.get("method")
        params = message.get("params") or {}
        if ident is None:  # a notification, such as notifications/initialized
            return None
        if method == "initialize":
            asked = params.get("protocolVersion")
            return _ok(
                ident,
                {
                    "protocolVersion": asked
                    if asked in SUPPORTED_VERSIONS
                    else SUPPORTED_VERSIONS[0],
                    "capabilities": {"tools": {"listChanged": False}},
                    "serverInfo": {"name": "splitfill", "version": "0.1.0"},
                    "instructions": "Resolve a SplitFill gateway by ENS name, list its pools, look up a document, quote a read, and buy one when buying is enabled.",
                },
            )
        if method == "ping":
            return _ok(ident, {})
        if method == "tools/list":
            return _ok(ident, {"tools": self.tools()})
        if method == "tools/call":
            try:
                data = self.call(str(params.get("name")), params.get("arguments") or {})
            except (
                Exception
            ) as error:  # a tool failure is a result, not a protocol error
                return _ok(
                    ident,
                    {
                        "content": [{"type": "text", "text": _safe(error)}],
                        "isError": True,
                    },
                )
            return _ok(
                ident,
                {
                    "content": [{"type": "text", "text": json.dumps(data, indent=2)}],
                    "isError": False,
                },
            )
        return _error(ident, -32601, f"method not found: {method}")


def _safe(error: Exception) -> str:
    text = str(error) or type(error).__name__
    return text[:400]


def _number(args: dict, key: str) -> int:
    value = args.get(key)
    if isinstance(value, str) and value.strip().isdigit():
        value = int(value)
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise ToolError(f"{key} must be a positive number")
    return value


def _section(pool: Any) -> dict:
    library = pool.library
    return {
        "id": library.id,
        "title": library.title,
        "section": library.section,
        "slug": library.slug,
        "pool_id": pool.pool_id,
        "model": pool.model,
        "status": library.status,
        "source": library.source,
        "readers_bucket": pool.readers_bucket,
    }


def _text(args: dict, key: str) -> str:
    value = args.get(key)
    if not isinstance(value, str) or not value.strip():
        raise ToolError(f"{key} is required")
    return value.strip()


def _ok(ident: Any, result: dict) -> dict:
    return {"jsonrpc": "2.0", "id": ident, "result": result}


def _error(ident: Any, code: int, text: str) -> dict:
    return {"jsonrpc": "2.0", "id": ident, "error": {"code": code, "message": text}}


def serve_stdio(server: Server) -> None:
    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            reply = server.handle(json.loads(line))
        except json.JSONDecodeError:
            reply = _error(None, -32700, "parse error")
        if reply is not None:
            print(json.dumps(reply), flush=True)


def http_handler(server: Server) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args: object) -> None:
            pass

        def _send(self, status: int, body: dict | None = None) -> None:
            raw = json.dumps(body).encode() if body is not None else b""
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(raw)

        def do_POST(self) -> None:
            if self.path != "/mcp":
                return self._send(404, {"error": "not found"})
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length > 64 * 1024:
                    return self._send(413, {"error": "request too large"})
                message = json.loads(self.rfile.read(length))
            except (ValueError, json.JSONDecodeError):
                return self._send(400, _error(None, -32700, "parse error"))
            reply = server.handle(message)
            self._send(202 if reply is None else 200, reply)

        def do_GET(self) -> None:
            self._send(405, {"error": "use POST /mcp"})

    return Handler


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument(
        "--http", type=int, metavar="PORT", help="serve POST /mcp on loopback"
    )
    options = parser.parse_args()
    server = Server()
    if options.http:
        ThreadingHTTPServer(
            ("127.0.0.1", options.http), http_handler(server)
        ).serve_forever()
    else:
        serve_stdio(server)


if __name__ == "__main__":
    main()
