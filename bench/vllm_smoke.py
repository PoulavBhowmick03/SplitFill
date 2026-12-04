"""Capture three sequential cache probes on a dedicated vLLM instance."""

import argparse
import json
import secrets
import time
from hashlib import sha256
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import BinaryIO
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import msgpack
import zmq

ROOT = Path(__file__).resolve().parents[1]
BLOCK_SIZE = 16
VLLM_VERSION = "0.32.0"


@dataclass
class Batch:
    sequence: int
    timestamp: float
    rank: int
    events: list[dict]


@dataclass
class Observation:
    label: str
    request_id: str | None
    prompt_tokens: int
    cached_tokens: int
    ttft_ms: float | None
    elapsed_ms: float
    batches: list[Batch]


def decode_batch(frames: list[bytes]) -> Batch:
    if len(frames) != 3 or frames[0] != b"kv" or len(frames[1]) != 8:
        raise ValueError("expected topic, eight-byte sequence, and KV event batch")
    timestamp, events, rank = msgpack.unpackb(frames[2], raw=False)
    if rank != 0:
        raise ValueError("the smoke test expects a single data-parallel rank")
    return Batch(int.from_bytes(frames[1], "big"), timestamp, rank, events)


def collect_events(socket: zmq.Socket, wait_ms: int) -> list[Batch]:
    events = []
    deadline = time.monotonic() + wait_ms / 1000
    while (remaining := deadline - time.monotonic()) > 0:
        if not socket.poll(max(1, round(remaining * 1000))):
            break
        events.append(decode_batch(socket.recv_multipart()))
    return events


def stream_usage(response: BinaryIO, started: float) -> tuple[dict, str | None, float]:
    usage, request_id, first_token = None, None, None
    for line in response:
        if not line.startswith(b"data:"):
            continue
        data = line.removeprefix(b"data:").strip()
        if data == b"[DONE]":
            if usage is None or first_token is None:
                raise ValueError("stream ended without content and usage")
            return usage, request_id, first_token
        chunk = json.loads(data)
        if "error" in chunk:
            raise ValueError(f"stream returned an error: {chunk['error']}")
        request_id = request_id or chunk.get("id")
        usage = chunk.get("usage") or usage
        if first_token is None and any(
            choice.get("delta", {}).get("content")
            for choice in chunk.get("choices", [])
        ):
            first_token = (time.monotonic() - started) * 1000
    raise ValueError("stream ended without [DONE]")


def observe(
    args: argparse.Namespace,
    socket: zmq.Socket,
    label: str,
    messages: list[dict],
    salt: str,
) -> Observation:
    row = measure_completion(args.url, args.model, label, messages, salt, args.mock)
    row.batches = collect_events(socket, args.event_wait_ms)
    return row


def measure_completion(
    url: str,
    model: str,
    label: str,
    messages: list[dict],
    salt: str,
    mock: bool = False,
) -> Observation:
    body = {
        "model": model,
        "messages": messages,
        "cache_salt": salt,
        "max_tokens": 8,
        "temperature": 0,
        "stream": not mock,
    }
    if not mock:
        body["stream_options"] = {"include_usage": True}
    request = Request(
        url.rstrip("/") + "/v1/chat/completions",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
    )
    started = time.monotonic()
    with urlopen(request, timeout=120) as response:
        content_type = response.headers.get_content_type()
        if mock:
            payload = json.load(response)
            usage, request_id, ttft_ms = payload["usage"], payload.get("id"), None
        else:
            if content_type != "text/event-stream":
                raise ValueError(f"expected SSE, received {content_type}")
            usage, request_id, ttft_ms = stream_usage(response, started)
    elapsed_ms = (time.monotonic() - started) * 1000
    prompt_tokens = usage.get("prompt_tokens")
    cached_tokens = (usage.get("prompt_tokens_details") or {}).get("cached_tokens")
    if type(prompt_tokens) is not int or type(cached_tokens) is not int:
        raise ValueError("response lacks integer prompt_tokens or cached_tokens")
    if not 0 <= cached_tokens <= prompt_tokens:
        raise ValueError("cached_tokens is outside the prompt range")
    return Observation(
        label,
        request_id,
        prompt_tokens,
        cached_tokens,
        ttft_ms,
        elapsed_ms,
        [],
    )


def stores(observation: Observation) -> list[dict]:
    return [
        event
        for batch in observation.batches
        for event in batch.events
        if event.get("type") == "BlockStored"
    ]


def keys(events: list[dict]) -> set:
    return {block for event in events for block in event["block_hashes"]}


def assess(rows: list[Observation], mock: bool) -> tuple[list[str], dict]:
    cold, warm, isolated = rows
    failures = []
    if (cold.cached_tokens, isolated.cached_tokens) != (0, 0):
        failures.append("fresh salts must each report zero cached tokens")
    if warm.cached_tokens == 0 or 10 * warm.cached_tokens < 9 * cold.prompt_tokens:
        failures.append("same-salt read must reuse at least 90% of the initial prompt")
    events = [stores(row) for row in rows]
    cold_keys, warm_keys, isolated_keys = map(keys, events)
    warm_parents = {event.get("parent_block_hash") for event in events[1]}
    warm_links = cold_keys & (warm_keys | warm_parents)
    if not cold_keys or not isolated_keys:
        failures.append("missing cold or isolated BlockStored evidence")
    if cold_keys & isolated_keys:
        failures.append("cold and isolated salts share published block hashes")
    if not warm_links:
        failures.append(
            "warm window has no published hash or parent from the cold window"
        )
    if any(event["block_size"] != BLOCK_SIZE for group in events for event in group):
        failures.append(f"expected {BLOCK_SIZE}-token cache blocks")
    if not mock and any(
        type(token) is not int
        for group in events
        for event in group
        for token in event["token_ids"]
    ):
        failures.append("upstream BlockStored token IDs must be integers")
    seq = [batch.sequence for row in rows for batch in row.batches]
    if any(previous + 1 != current for previous, current in zip(seq, seq[1:])):
        failures.append("KV event sequence has a gap or duplicate during capture")
    evidence = {
        "stored_hashes_by_window": [len(cold_keys), len(warm_keys), len(isolated_keys)],
        "warm_links_to_cold": len(warm_links),
        "cold_isolated_overlap": len(cold_keys & isolated_keys),
        "observed_sequences": seq,
    }
    return failures, evidence


def safe_json(value: object) -> str:
    if isinstance(value, bytes):
        return "0x" + value.hex()
    raise TypeError(f"unsupported JSON value {type(value).__name__}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default="http://127.0.0.1:8001")
    parser.add_argument("--events", default="tcp://127.0.0.1:5557")
    parser.add_argument("--model", default="splitfill-smoke")
    parser.add_argument("--repeat", type=int, default=65)
    parser.add_argument("--event-wait-ms", type=int, default=750)
    parser.add_argument("--output", type=Path, required=True)
    backends = parser.add_mutually_exclusive_group()
    backends.add_argument(
        "--mock", action="store_true", help="exercise the harness without SSE"
    )
    backends.add_argument(
        "--metal", action="store_true", help="probe a local vLLM Metal server"
    )
    args = parser.parse_args()
    if args.repeat < 1 or args.event_wait_ms < 1:
        parser.error("repeat and event-wait-ms must be positive")

    document = (ROOT / "fixtures/docs/filing.txt").read_text().strip()
    public = "\n\n".join([document] * args.repeat)
    run_id = secrets.token_hex(12)
    questions = [
        "How did fare revenue change? Cite the report period, explain which schedule changed, "
        "and include the percentage as a number. Answer this question in one short sentence.",
        "What was the largest capital expense? Identify the type of infrastructure, "
        "the month it entered service, and its stated operating purpose. Use one concise sentence.",
        "How did fare revenue change? Cite the report period, explain which schedule changed, "
        "and include the percentage as a number. Answer this question in one short sentence.",
    ]
    rows = []
    transport_error = None
    version = None
    with zmq.Context() as context, context.socket(zmq.SUB) as socket:
        socket.setsockopt(zmq.LINGER, 0)
        socket.setsockopt(zmq.SUBSCRIBE, b"kv")
        socket.connect(args.events)
        try:
            if not args.mock:
                with urlopen(args.url.rstrip("/") + "/version", timeout=10) as response:
                    version = json.load(response).get("version")
                supported = (
                    {VLLM_VERSION, f"{VLLM_VERSION}+cpu"}
                    if args.metal
                    else {VLLM_VERSION}
                )
                if version not in supported:
                    raise ValueError(
                        f"expected vLLM {VLLM_VERSION}, received {version}"
                    )
            collect_events(
                socket, 750
            )  # Allow the subscription to reach the publisher.
            for label, question in zip(
                ("cold", "warm", "isolated"), questions, strict=True
            ):
                salt = (
                    f"splitfill-{run_id}-{'other' if label == 'isolated' else 'shared'}"
                )
                rows.append(
                    observe(
                        args,
                        socket,
                        label,
                        [
                            {"role": "system", "content": public},
                            {"role": "user", "content": question},
                        ],
                        salt,
                    )
                )
        except HTTPError as error:
            transport_error = (
                f"HTTP {error.code}: {error.read(2048).decode(errors='replace')}"
            )
        except (KeyError, OSError, TypeError, ValueError, zmq.ZMQError) as error:
            transport_error = str(error)

    failures, evidence = (
        ([transport_error], {}) if transport_error else assess(rows, args.mock)
    )
    backend = "mock-vllm" if args.mock else "vllm-metal" if args.metal else "vllm"
    report = {
        "run_id": run_id,
        "backend": backend,
        "model": args.model,
        "version": version,
        "fixture_repetitions": args.repeat,
        "public_prefix_sha256": sha256(public.encode()).hexdigest(),
        "passed": not failures,
        "failures": failures,
        "evidence": evidence,
        "observations": [asdict(row) for row in rows],
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2, default=safe_json) + "\n")
    for row in rows:
        ttft = "unavailable" if row.ttft_ms is None else f"{row.ttft_ms:.1f}ms"
        print(
            f"{row.label:8} cached={row.cached_tokens}/{row.prompt_tokens} TTFT={ttft}"
        )
    for failure in failures:
        print(f"FAIL: {failure}")
    print(f"Evidence: {args.output}")
    return int(bool(failures))


if __name__ == "__main__":
    raise SystemExit(main())
