"""Compare paid gateway reads with a dedicated vLLM engine's KV event feed."""

import argparse
import json
import secrets
import sqlite3
import subprocess
import tempfile
import threading
from collections import Counter
from contextlib import ExitStack
from dataclasses import asdict, dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import zmq

from local_chain import ROOT, LocalChain, b64, decoded, http, port, stop, wait_http
from vllm_smoke import BLOCK_SIZE, VLLM_VERSION, Batch, collect_events, safe_json

MODELS = ("splitfill-a", "splitfill-b")
TOTAL = 100


@dataclass
class CacheTrace:
    blocks: dict = field(default_factory=dict)
    by_hash: dict = field(default_factory=dict)
    events: Counter = field(default_factory=Counter)
    last_sequence: int | None = None

    def apply(self, batches: list[Batch]) -> None:
        for batch in batches:
            if (
                self.last_sequence is not None
                and batch.sequence != self.last_sequence + 1
            ):
                raise RuntimeError(f"KV event sequence jumped to {batch.sequence}")
            self.last_sequence = batch.sequence
            for event in batch.events:
                kind = event["type"]
                self.events[kind] += 1
                if kind == "AllBlocksCleared":
                    self.blocks.clear()
                    self.by_hash.clear()
                    continue
                if event.get("group_idx", 0) != 0 or event.get("medium") != "GPU":
                    raise RuntimeError(f"unexpected KV event group or medium: {kind}")
                hashes = event["block_hashes"]
                if kind == "BlockRemoved":
                    for block_hash in hashes:
                        key = self.by_hash.pop(block_hash, None)
                        if key is not None:
                            del self.blocks[key]
                    continue
                if kind != "BlockStored":
                    raise RuntimeError(f"unexpected KV event {kind}")
                size = event["block_size"]
                tokens = event["token_ids"]
                if size != BLOCK_SIZE or len(tokens) != size * len(hashes):
                    raise RuntimeError("unexpected block size or token span")
                parent = event.get("parent_block_hash")
                extras = event.get("extra_keys") or [None] * len(hashes)
                for index, block_hash in enumerate(hashes):
                    words = tuple(tokens[index * size : (index + 1) * size])
                    extra = extras[index]
                    if extra and (
                        parent is not None
                        or len(extra) != 1
                        or not isinstance(extra[0], str)
                    ):
                        raise RuntimeError("expected only first-block salt metadata")
                    key = (parent, words, extra[0] if extra else None)
                    previous = self.blocks.get(key)
                    if previous is not None and previous != block_hash:
                        raise RuntimeError("a live block changed identity")
                    if block_hash in self.by_hash and self.by_hash[block_hash] != key:
                        raise RuntimeError(
                            "a live hash identified two different blocks"
                        )
                    self.blocks[key] = block_hash
                    self.by_hash[block_hash] = key
                    parent = block_hash

    def cached(self, tokens: list[int], salt: str) -> int:
        parent, cached = None, 0
        # vLLM computes at least the final prompt token to obtain logits.
        for offset in range(
            0, (len(tokens) - 1) // BLOCK_SIZE * BLOCK_SIZE, BLOCK_SIZE
        ):
            key = (
                parent,
                tuple(tokens[offset : offset + BLOCK_SIZE]),
                salt if offset == 0 else None,
            )
            if key not in self.blocks:
                break
            parent = self.blocks[key]
            cached += BLOCK_SIZE
        return cached


def tokenize(upstream: str, model: str, messages: list[dict]) -> list[int]:
    status, output, _ = http(
        f"{upstream}/tokenize", {"model": model, "messages": messages}
    )
    if status != 200 or not isinstance(output.get("tokens"), list):
        raise RuntimeError(f"tokenization failed: {status} {output}")
    return output["tokens"]


def relay(upstream: str, captures: list[dict]) -> ThreadingHTTPServer:
    class Recorder(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            if self.path not in ("/v1/chat/completions", "/tokenize"):
                self.send_error(404)
                return
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            try:
                if self.path == "/v1/chat/completions":
                    tokens = tokenize(upstream, body["model"], body["messages"])
                    captures.append({"salt": body["cache_salt"], "tokens": tokens})
                status, output, _ = http(upstream + self.path, body)
            except (RuntimeError, OSError) as error:
                status, output = 502, {"error": str(error)}
            payload = json.dumps(output).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *_args: object) -> None:
            pass

    return ThreadingHTTPServer(("127.0.0.1", 0), Recorder)


@dataclass
class Gateway:
    model: str
    port: int
    pool: str
    database: Path

    def reads(self) -> int:
        with sqlite3.connect(f"{self.database.as_uri()}?mode=ro", uri=True) as db:
            return db.execute(
                "SELECT COUNT(*) FROM reads WHERE settlement IS NOT NULL"
            ).fetchone()[0]

    def record(
        self, chain: LocalChain, reader: int, index: int
    ) -> tuple[dict, dict, dict]:
        url = f"http://127.0.0.1:{self.port}/v1/chat/completions"
        body = {
            "model": self.model,
            "messages": [
                {
                    "role": "user",
                    "content": (
                        f"For analyst {reader}, report the change in revenue and which schedule caused it. "
                        "Use the figures in the report and include one sentence of explanation."
                    ),
                }
            ],
            "max_tokens": 8,
        }
        headers = {"X-SplitFill-Pool": self.pool}
        status, quote, response = http(url, body, headers)
        if status != 402 or quote.get("n_next") != index:
            raise RuntimeError(f"incorrect gateway quote: {status} {quote}")
        payment = chain.sign_offer(decoded(response["payment-required"]), reader)
        status, output, response = http(
            url, body, {**headers, "PAYMENT-SIGNATURE": b64(payment)}
        )
        if status != 200 or output["splitfill"]["reader_index"] != index:
            raise RuntimeError(f"gateway settlement failed: {status} {output}")
        receipt = decoded(response["payment-response"])
        if not receipt["success"] or self.reads() != index:
            raise RuntimeError("settled read was not committed to the gateway ledger")
        return quote, output, receipt


def drive(
    args: argparse.Namespace,
    client: zmq.Socket,
    trace: CacheTrace,
    report: dict,
    stack: ExitStack,
    start,
    scratch: Path,
) -> None:
    document = (ROOT / "fixtures/docs/filing.txt").read_text().strip()
    shared_tokens = {
        model: tokenize(args.url, model, [{"role": "system", "content": document}])
        for model in MODELS
    }
    captures = []
    recorder = relay(args.url, captures)
    stack.callback(recorder.server_close)
    threading.Thread(target=recorder.serve_forever, daemon=True).start()
    stack.callback(recorder.shutdown)
    relay_url = f"http://127.0.0.1:{recorder.server_port}"

    # Readers reuse test wallets across the two pools. Each wallet pays once per pool.
    chain = LocalChain.start(start, TOTAL // 2)
    gateways = []
    for model in MODELS:
        database = scratch / f"{model}.sqlite3"
        address = port()
        pool, env = chain.gateway(stack, model, relay_url, database, address)
        env["VLLM_KV_EVENTS"] = args.events
        env["VLLM_KV_TOPIC"] = "kv"
        start(str(ROOT / "target/debug/splitfill-gateway"), env=env)
        wait_http(f"http://127.0.0.1:{address}/healthz")
        gateways.append(Gateway(model, address, pool, database))

    # Alternate between pools. Standalone requests fill the same physical
    # cache under unrelated salts and drive eviction without changing the ledgers.
    pressure_before = {25, 51, 77}
    for sequence in range(1, TOTAL + 1):
        if sequence in pressure_before:
            previous = trace.events["BlockRemoved"]
            batches = []
            for _ in range(4):
                status, out, _ = http(
                    f"{args.url}/v1/chat/completions",
                    {
                        "model": MODELS[0],
                        "messages": [
                            {"role": "system", "content": "\n\n".join([document] * 4)},
                            {
                                "role": "user",
                                "content": "State the reported change in revenue.",
                            },
                        ],
                        "max_tokens": 1,
                        "cache_salt": secrets.token_hex(16),
                    },
                )
                if status != 200:
                    raise RuntimeError(f"cache pressure failed: {status} {out}")
                batches.extend(collect_events(client, args.event_wait_ms))
            trace.apply(batches)
            removed_count = trace.events["BlockRemoved"] - previous
            if not removed_count:
                raise RuntimeError("cache pressure caused no observable eviction")
            report["pressure"].append(
                {
                    "before_read": sequence,
                    "removal_events": removed_count,
                    "batches": [asdict(batch) for batch in batches],
                }
            )

        gateway = gateways[(sequence - 1) % 2]
        reader = (sequence + 1) // 2
        previous = gateway.reads()
        captured_before = len(captures)
        quote, completion, receipt = gateway.record(chain, reader, previous + 1)
        if len(captures) != captured_before + 1:
            raise RuntimeError("expected exactly one captured inference request")
        capture = captures[-1]
        tokens, salt = capture["tokens"], capture["salt"]
        common = 0
        for public, actual in zip(shared_tokens[gateway.model], tokens):
            if public != actual:
                break
            common += 1
        public_blocks = common // BLOCK_SIZE * BLOCK_SIZE
        if not public_blocks:
            raise RuntimeError(
                "tokenized public prefix has no reusable complete blocks"
            )
        ledger_expected = public_blocks if previous else 0
        event_expected = trace.cached(tokens, salt)
        observed = completion["usage"]["prompt_tokens_details"]["cached_tokens"]
        if type(observed) is not int:
            raise RuntimeError("vLLM did not report an integer cache hit count")
        batches = collect_events(client, args.event_wait_ms)
        trace.apply(batches)
        report["reads"].append(
            {
                "request": sequence,
                "model": gateway.model,
                "pool": gateway.pool,
                "ledger_readers_before": previous,
                "quote_amount": quote["prefix_price"],
                "transaction": receipt["transaction"],
                "gateway_prompt_tokens": len(tokens),
                "shared_public_tokens": public_blocks,
                "gateway_residency_before": completion["splitfill"].get(
                    "cache_residency_before"
                ),
                "observer_prompt_ids": tokens,
                "observer_cache_salt": salt,
                "ledger_expected_cached_tokens": ledger_expected,
                "event_expected_cached_tokens": event_expected,
                "reported_cached_tokens": observed,
                "ledger_agrees": (ledger_expected > 0) == (event_expected > 0)
                and abs(ledger_expected - event_expected) <= BLOCK_SIZE,
                "usage_agrees": (event_expected > 0) == (observed > 0)
                and abs(event_expected - observed) <= BLOCK_SIZE,
                "batches": [asdict(batch) for batch in batches],
            }
        )
        if sequence % 25 == 0:
            print(f"Recorded {sequence}/{TOTAL} gateway reads", flush=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True)
    parser.add_argument("--events", required=True)
    parser.add_argument("--event-wait-ms", type=int, default=180)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if args.event_wait_ms < 1:
        parser.error("event-wait-ms must be positive")
    args.url = args.url.rstrip("/")
    status, version, _ = http(f"{args.url}/version")
    if status != 200 or version.get("version") != VLLM_VERSION:
        raise RuntimeError(f"expected vLLM {VLLM_VERSION}, received {status} {version}")

    report = {"vllm_version": VLLM_VERSION, "reads": [], "pressure": [], "error": None}
    trace = CacheTrace()
    with ExitStack() as stack:
        scratch = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        args.output.parent.mkdir(parents=True, exist_ok=True)
        log = stack.enter_context(args.output.with_suffix(".log").open("w"))
        context = stack.enter_context(zmq.Context())
        client = stack.enter_context(context.socket(zmq.SUB))
        client.setsockopt(zmq.LINGER, 0)
        client.setsockopt(zmq.SUBSCRIBE, b"kv")
        client.connect(args.events)

        def start(*command: str, cwd: Path = ROOT, env: dict | None = None):
            process = subprocess.Popen(
                command, cwd=cwd, env=env, stdout=log, stderr=log
            )
            stack.callback(stop, process)
            return process

        try:
            trace.apply(collect_events(client, 750))
            drive(args, client, trace, report, stack, start, scratch)
        except (KeyError, ValueError, RuntimeError, OSError) as error:
            report["error"] = str(error)

    ledger_matches = sum(row["ledger_agrees"] for row in report["reads"])
    usage_matches = sum(row["usage_agrees"] for row in report["reads"])
    known = [
        row
        for row in report["reads"]
        if row["gateway_residency_before"] in ("resident", "cold")
    ]
    verified = sum(
        (row["gateway_residency_before"] == "resident")
        == (row["event_expected_cached_tokens"] > 0)
        for row in known
    )
    report["summary"] = {
        "gateway_observation_known": len(known),
        "gateway_observation_matches": verified,
        "requests": len(report["reads"]),
        "ledger_event_matches": ledger_matches,
        "event_usage_matches": usage_matches,
        "events": dict(trace.events),
        "accepted": len(report["reads"]) == TOTAL
        and ledger_matches >= 99
        and usage_matches == TOTAL
        and report["error"] is None,
    }
    args.output.write_text(json.dumps(report, indent=2, default=safe_json) + "\n")
    print(json.dumps(report["summary"]), flush=True)
    if report["error"]:
        print(f"ERROR: {report['error']}")
        return 2
    print(f"Evidence: {args.output}")
    return int(not report["summary"]["accepted"])


if __name__ == "__main__":
    raise SystemExit(main())
