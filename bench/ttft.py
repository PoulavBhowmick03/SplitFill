"""Compare isolated and shared prefix caches with paired streaming requests."""

import argparse
import json
import math
import secrets
from dataclasses import asdict
from hashlib import sha256
from pathlib import Path
from statistics import median
from urllib.request import urlopen

from vllm_smoke import ROOT, Observation, measure_completion


def summarize(rows: list[Observation]) -> dict:
    measurements = sorted(row.ttft_ms for row in rows if row.ttft_ms is not None)
    if len(measurements) != len(rows):
        raise ValueError("all measured requests must contain streaming content")
    prompt = sum(row.prompt_tokens for row in rows)
    cached = sum(row.cached_tokens for row in rows)
    return {
        "requests": len(rows),
        "ttft_p50_ms": median(measurements),
        "ttft_p95_ms": measurements[math.ceil(len(measurements) * 0.95) - 1],
        "cache_hit_fraction": cached / prompt,
        "uncached_prompt_tokens": prompt - cached,
        "prompt_tokens_per_second": prompt * 1000 / sum(row.elapsed_ms for row in rows),
    }


def compare(url: str, model: str, run_id: str, repeats: int, readers: int) -> dict:
    document = (ROOT / "fixtures/docs/filing.txt").read_text().strip()
    prefix = "\n\n".join([document] * repeats)
    isolated, pooled = [], []
    shared_salt = f"{run_id}-{repeats}-shared"
    for reader in range(readers):
        messages = [
            {"role": "system", "content": prefix},
            {
                "role": "user",
                "content": f"Analyst {reader + 1}: What does the report say about fare revenue? "
                "Include the reporting period and percentage in a single sentence.",
            },
        ]
        pair = [
            ("isolated", f"{run_id}-{repeats}-reader-{reader}", isolated),
            ("pooled", shared_salt, pooled),
        ]
        # Alternate which mode runs first to distribute request-order effects.
        for label, salt, rows in pair[:: 1 if reader % 2 == 0 else -1]:
            rows.append(measure_completion(url, model, label, messages, salt))

    failures = []
    if pooled[0].cached_tokens or any(row.cached_tokens for row in isolated):
        failures.append("fresh salts returned cached tokens")
    if any(row.cached_tokens * 10 < pooled[0].prompt_tokens * 9 for row in pooled[1:]):
        failures.append("a warm read reused less than 90% of the initial prompt")
    if any(
        a.prompt_tokens != b.prompt_tokens
        for a, b in zip(isolated, pooled, strict=True)
    ):
        failures.append("matched requests produced different prompt lengths")
    return {
        "document_repetitions": repeats,
        "public_prefix_sha256": sha256(prefix.encode()).hexdigest(),
        "failures": failures,
        "isolated": summarize(isolated),
        "pooled": summarize(pooled),
        "pooled_warm": summarize(pooled[1:]),
        "isolated_observations": [asdict(row) for row in isolated],
        "pooled_observations": [asdict(row) for row in pooled],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default="http://127.0.0.1:8001")
    parser.add_argument("--model", default="splitfill-smoke")
    parser.add_argument("--readers", type=int, default=30)
    parser.add_argument("--repeats", nargs="+", type=int, default=[4, 32])
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if (
        args.readers < 2
        or min(args.repeats) < 1
        or len(set(args.repeats)) != len(args.repeats)
    ):
        parser.error(
            "use at least two readers and distinct positive document repetition counts"
        )
    url = args.url.rstrip("/")
    with urlopen(f"{url}/version", timeout=10) as response:
        version = json.load(response)["version"]
    run_id = secrets.token_hex(12)
    # Exercise generation before collecting cold-cache measurements.
    measure_completion(
        url,
        args.model,
        "startup",
        [{"role": "user", "content": "Reply with a short greeting."}],
        f"{run_id}-startup",
    )
    comparisons = [
        compare(url, args.model, run_id, repeats, args.readers)
        for repeats in args.repeats
    ]
    passed = not any(result["failures"] for result in comparisons)
    report = {
        "run_id": run_id,
        "version": version,
        "served_model": args.model,
        "readers_per_arm": args.readers,
        "passed": passed,
        "comparisons": comparisons,
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + "\n")
    for result in comparisons:
        print(
            f"{result['document_repetitions']} document repetitions: "
            f"isolated p50 {result['isolated']['ttft_p50_ms']:.1f} ms, "
            f"warm pooled p50 {result['pooled_warm']['ttft_p50_ms']:.1f} ms"
        )
        for failure in result["failures"]:
            print(f"FAIL: {failure}")
    return int(not passed)


if __name__ == "__main__":
    raise SystemExit(main())
