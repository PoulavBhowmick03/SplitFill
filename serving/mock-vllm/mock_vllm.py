"""Local vLLM simulator for the SplitFill development stack."""

import hashlib
import threading
import time
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager

import msgpack
import zmq
from fastapi import FastAPI

BLOCK = 16


class Engine:
    def __init__(
        self,
        capacity_blocks: int = 1024,
        ms_per_token: float = 0.0,
        zmq_endpoint: str | None = None,
        topic: bytes = b"kv",
    ) -> None:
        if capacity_blocks < 1 or ms_per_token < 0:
            raise ValueError("capacity must be positive and delay must be nonnegative")
        self.capacity = capacity_blocks
        self.ms_per_token = ms_per_token
        self.cache: "OrderedDict[bytes, None]" = OrderedDict()  # LRU of block hashes
        self.lock = threading.Lock()
        self.queries = 0
        self.hits = 0
        self.topic = topic
        self.publisher = None
        self.endpoint = None
        self.seq = 0
        if zmq_endpoint:
            self.publisher = ThreadPoolExecutor(max_workers=1)
            try:
                self.endpoint = self.publisher.submit(self._bind, zmq_endpoint).result()
            except BaseException:
                self.publisher.shutdown()
                raise

    def _bind(self, endpoint: str) -> str:
        socket = zmq.Context.instance().socket(zmq.PUB)
        try:
            socket.bind(endpoint)
            self.socket = socket
            return socket.getsockopt_string(zmq.LAST_ENDPOINT)
        except BaseException:
            socket.close(linger=0)
            raise

    def close(self) -> None:
        if self.publisher:
            self.publisher.submit(self.socket.close, linger=0).result()
            self.publisher.shutdown()
            self.publisher = None

    def _emit(self, events: list[dict]) -> None:
        if not self.publisher or not events:
            return
        batch = msgpack.packb([time.time(), events, 0], use_bin_type=True)
        frames = [self.topic, self.seq.to_bytes(8, "big"), batch]
        self.publisher.submit(self.socket.send_multipart, frames).result()
        self.seq += 1

    @staticmethod
    def tokenize(text: str) -> list[str]:
        return text.split()

    @staticmethod
    def token_id(token: str) -> int:
        return int.from_bytes(
            hashlib.blake2s(token.encode(), digest_size=4).digest(), "big"
        )

    def block_hashes(self, tokens: list[str], salt: str | None) -> list[bytes]:
        hashes, parent = [], None
        for i in range(0, len(tokens) - len(tokens) % BLOCK, BLOCK):
            h = hashlib.sha256()
            # real vLLM injects cache_salt into the FIRST block hash only; chaining carries it on
            h.update(parent if parent else (b"salt:" + (salt or "").encode()))
            h.update(" ".join(tokens[i : i + BLOCK]).encode())
            parent = h.digest()
            hashes.append(parent)
        return hashes

    def process(self, text: str, salt: str | None = None) -> dict[str, int]:
        tokens = self.tokenize(text)
        hashes = self.block_hashes(tokens, salt)
        events = []
        with self.lock:
            cached = 0
            # real vLLM: max hit = prompt_len-1 (last token recomputed), block aligned
            max_hit_blocks = max(0, (len(tokens) - 1) // BLOCK)
            for h in hashes[:max_hit_blocks]:
                if h in self.cache:
                    self.cache.move_to_end(h)
                    cached += 1
                else:
                    break
            self.queries += len(tokens)
            self.hits += cached * BLOCK
            created = []
            for idx in range(cached, len(hashes)):
                h = hashes[idx]
                self.cache[h] = None
                created.append(idx)
            if created:
                events.append(
                    {
                        "type": "BlockStored",
                        "block_hashes": [
                            int.from_bytes(hashes[i][-8:], "big") for i in created
                        ],
                        "parent_block_hash": int.from_bytes(
                            hashes[created[0] - 1][-8:], "big"
                        )
                        if created[0]
                        else None,
                        "token_ids": [
                            self.token_id(t)
                            for i in created
                            for t in tokens[i * BLOCK : (i + 1) * BLOCK]
                        ],
                        "block_size": BLOCK,
                        "lora_id": None,
                        "medium": "GPU",
                        "lora_name": None,
                        "extra_keys": [
                            [salt] if i == 0 and salt else None for i in created
                        ],
                    }
                )
            evicted = []
            while len(self.cache) > self.capacity:
                h, _ = self.cache.popitem(last=False)
                evicted.append(int.from_bytes(h[-8:], "big"))
            if evicted:
                events.append(
                    {"type": "BlockRemoved", "block_hashes": evicted, "medium": "GPU"}
                )
            self._emit(events)
        uncached = len(tokens) - cached * BLOCK
        time.sleep(self.ms_per_token * uncached / 1000.0)
        return {
            "prompt_tokens": len(tokens),
            "cached": cached * BLOCK,
            "created": len(created) * BLOCK,
            "uncached": uncached,
        }

    def clear(self) -> None:
        with self.lock:
            self.cache.clear()
            self._emit([{"type": "AllBlocksCleared"}])

    def metrics(self) -> str:
        with self.lock:
            usage = len(self.cache) / self.capacity
            queries, hits = self.queries, self.hits
        return (
            f"vllm:kv_cache_usage_perc {usage}\n"
            f"vllm:prefix_cache_queries_total {queries}\n"
            f"vllm:prefix_cache_hits_total {hits}\n"
        )


def build_app(engine: Engine, max_model_len: int = 12288) -> FastAPI:
    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        try:
            yield
        finally:
            engine.close()

    app = FastAPI(lifespan=lifespan)

    def usage_body(r, model):
        return {
            "model": model,
            "usage": {
                "prompt_tokens": r["prompt_tokens"],
                "completion_tokens": 1,
                "total_tokens": r["prompt_tokens"] + 1,
                "prompt_tokens_details": {
                    "cached_tokens": r["cached"],
                    "created_cache_tokens": r["created"],
                },
            },
        }

    def content(body: dict) -> str:
        return "\n".join(
            m.get("content", "") if isinstance(m.get("content"), str) else ""
            for m in body.get("messages", [])
        )

    @app.post("/tokenize")
    def tokenize(body: dict):
        tokens = [engine.token_id(token) for token in engine.tokenize(content(body))]
        # Same fields as vLLM's /tokenize.
        return {"count": len(tokens), "max_model_len": max_model_len, "tokens": tokens}

    def answer(body: dict) -> str:
        """`ok`, or, when asked to quote (the gateway's splitfill.cite instruction),
        one real line of the system text and one invented line, so a client can see
        both outcomes of the quote check."""
        messages = [m for m in body.get("messages", []) if isinstance(m, dict)]
        asked = any(
            m.get("role") == "user" and 'starting with "> "' in str(m.get("content"))
            for m in messages
        )
        system = next(
            (str(m.get("content")) for m in messages if m.get("role") == "system"), ""
        )
        line = next((part.strip() for part in system.splitlines() if part.strip()), "")
        if not asked or not line:
            return "ok"
        return f"ok\n> {line}\n> This sentence is not in the document at all."

    @app.post("/v1/chat/completions")
    def chat(body: dict):
        r = engine.process(content(body), body.get("cache_salt"))
        out = usage_body(r, body.get("model", "mock"))
        out["choices"] = [
            {
                "index": 0,
                "finish_reason": "stop",
                "message": {"role": "assistant", "content": answer(body)},
            }
        ]
        return out

    @app.post("/v1/completions")
    def completions(body: dict):
        p = body.get("prompt", "")
        r = engine.process(
            p if isinstance(p, str) else " ".join(p), body.get("cache_salt")
        )
        out = usage_body(r, body.get("model", "mock"))
        out["choices"] = [{"index": 0, "finish_reason": "stop", "text": "ok"}]
        return out

    @app.get("/metrics")
    def metrics():
        from fastapi.responses import PlainTextResponse

        return PlainTextResponse(engine.metrics())

    @app.post("/reset")
    def reset():
        engine.clear()
        return {}

    return app


if __name__ == "__main__":
    import argparse

    import uvicorn

    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8001)
    ap.add_argument("--zmq", default="tcp://127.0.0.1:5557")
    ap.add_argument("--capacity-blocks", type=int, default=1024)
    ap.add_argument("--ms-per-token", type=float, default=0.5)
    ap.add_argument("--max-model-len", type=int, default=12288)
    a = ap.parse_args()
    eng = Engine(a.capacity_blocks, a.ms_per_token, a.zmq)
    uvicorn.run(build_app(eng, a.max_model_len), port=a.port)
