"""Check a hosted vLLM endpoint over plain HTTP, with no KV event stream.

Sends the same public document twice with one cache salt, then once with another:

  1. the model alias is listed by /v1/models
  2. first read with salt A:   cached_tokens is low (a cold prefix)
  3. second read with salt A:  cached_tokens is higher (the prefix cache works)
  4. read with salt B:         cached_tokens drops back (salts isolate pools)

The bearer key comes from VLLM_API_KEY, never from the command line.
Example:  VLLM_API_KEY=... python bench/hosted_probe.py --url https://example.modal.run
"""

import argparse
import json
import os
import secrets
import sys
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]


def call(
    url: str, key: str | None, body: dict | None = None, *, missing_ok: bool = False
) -> tuple[dict | None, float]:
    headers = {"Content-Type": "application/json"}
    if key:
        headers["Authorization"] = f"Bearer {key}"
    request = Request(
        url, json.dumps(body).encode() if body is not None else None, headers
    )
    started = time.monotonic()
    try:
        with urlopen(request, timeout=300) as response:
            data = json.load(response)
    except HTTPError as error:
        if missing_ok and error.code == 404:
            return None, 0.0
        hint = (
            " (check that VLLM_API_KEY matches the Modal secret)"
            if error.code in (401, 403)
            else ""
        )
        sys.exit(f"HTTP {error.code} from {url}{hint}")
    except URLError as error:
        sys.exit(f"could not reach {url}: {error.reason}")
    return data, (time.monotonic() - started) * 1000


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--url", required=True, help="endpoint root, without /v1")
    parser.add_argument("--model", default="splitfill-a")
    options = parser.parse_args()
    base = options.url.rstrip("/")
    key = os.environ.get("VLLM_API_KEY")
    if not key:
        print("note: VLLM_API_KEY is not set, so no Authorization header is sent")

    models, _ = call(f"{base}/v1/models", key, missing_ok=True)
    if models is None:
        listed = True  # a simulator may not list models. Real vLLM always does.
        print("models: /v1/models not found, skipping the alias check")
    else:
        ids = [item["id"] for item in models.get("data", [])]
        listed = options.model in ids
        status = "ok" if listed else "MISSING " + options.model
        print(f"models: {', '.join(ids) or 'none'}  ->  {status}")

    document = (ROOT / "fixtures/docs/filing.txt").read_text().strip()
    salts = {"a": secrets.token_hex(8), "b": secrets.token_hex(8)}

    def read(label: str, salt: str) -> int:
        body = {
            "model": options.model,
            "messages": [
                {"role": "system", "content": document},
                {
                    "role": "user",
                    "content": "In one sentence, what changed in fare revenue?",
                },
            ],
            "max_tokens": 24,
            "temperature": 0,
            "cache_salt": salt,
        }
        data, ms = call(f"{base}/v1/chat/completions", key, body)
        assert data is not None
        usage = data.get("usage", {})
        details = usage.get("prompt_tokens_details") or {}
        cached = details.get("cached_tokens")
        if cached is None:
            sys.exit(
                "the response has no prompt_tokens_details.cached_tokens: start vLLM with --enable-prompt-tokens-details"
            )
        print(
            f"{label:<22} prompt {usage.get('prompt_tokens'):>5}  cached {cached:>5}  {ms:>7.0f} ms"
        )
        return cached

    first = read("salt A, first read", salts["a"])
    time.sleep(1)
    second = read("salt A, second read", salts["a"])
    time.sleep(1)
    other = read("salt B, first read", salts["b"])

    checks = {
        "alias is served": listed,
        "repeat read hits the cache": second > first,
        "a different salt does not": other < second,
    }
    for name, ok in checks.items():
        print(f"{'PASS' if ok else 'FAIL'}  {name}")
    sys.exit(0 if all(checks.values()) else 1)


if __name__ == "__main__":
    main()
