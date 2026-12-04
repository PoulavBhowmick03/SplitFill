"""Measure cold vs warm latency to detect dishonest cache hit/miss reporting."""

from __future__ import annotations

import argparse
import json
import time
from collections.abc import Callable, Sequence
from statistics import median
from typing import Literal

import httpx
from pydantic import BaseModel, ConfigDict


class ProbeObservation(BaseModel):
    model_config = ConfigDict(frozen=True)
    label: Literal["cold", "warm"]
    elapsed_ms: float
    reported_hit: bool
    cached_tokens: int = 0


class AuditReport(BaseModel):
    model_config = ConfigDict(frozen=True)
    samples: int
    cold_median_ms: float
    warm_median_ms: float
    threshold_ms: float
    false_hit_rate: float
    false_miss_rate: float
    passed: bool


def evaluate_observations(
    observations: Sequence[ProbeObservation],
    *,
    ratio_threshold: float = 0.65,
    max_error_rate: float = 0.1,
) -> AuditReport:
    """Compare reported cache hits/misses against measured cold/warm latency."""
    cold = [row.elapsed_ms for row in observations if row.label == "cold"]
    warm = [row.elapsed_ms for row in observations if row.label == "warm"]
    if not cold or not warm:
        raise ValueError("audit requires both cold and warm observations")

    cold_med = median(cold)
    warm_med = median(warm)
    threshold = cold_med * ratio_threshold

    reported_hits = [row for row in observations if row.reported_hit]
    reported_misses = [row for row in observations if not row.reported_hit]

    false_hits = sum(1 for row in reported_hits if row.elapsed_ms > threshold)
    false_misses = sum(1 for row in reported_misses if row.elapsed_ms <= threshold)

    false_hit_rate = false_hits / len(reported_hits) if reported_hits else 0.0
    false_miss_rate = false_misses / len(reported_misses) if reported_misses else 0.0
    passed = (
        cold_med > warm_med
        and false_hit_rate <= max_error_rate
        and false_miss_rate <= max_error_rate
    )
    return AuditReport(
        samples=len(observations),
        cold_median_ms=cold_med,
        warm_median_ms=warm_med,
        threshold_ms=threshold,
        false_hit_rate=false_hit_rate,
        false_miss_rate=false_miss_rate,
        passed=passed,
    )


def probe_endpoint(
    base_url: str,
    *,
    model: str,
    prefix: str,
    pairs: int = 5,
    transport: httpx.BaseTransport | None = None,
    clock: Callable[[], float] = time.perf_counter,
) -> AuditReport:
    """Send paired cold (unique salt) and warm (shared salt) probes to a vLLM endpoint."""
    observations: list[ProbeObservation] = []
    endpoint = base_url.rstrip("/") + "/v1/chat/completions"
    with httpx.Client(transport=transport, timeout=30, trust_env=False) as client:
        warm_salt = "splitfill-audit-warm"
        # Prime the shared prefix once before measuring warm hits.
        client.post(
            endpoint,
            json={
                "model": model,
                "messages": [
                    {"role": "system", "content": prefix},
                    {"role": "user", "content": "Warmup probe."},
                ],
                "cache_salt": warm_salt,
                "stream": False,
                "max_tokens": 8,
            },
        ).raise_for_status()

        for index in range(pairs):
            for label, salt in (
                ("cold", f"splitfill-audit-cold-{index}"),
                ("warm", warm_salt),
            ):
                started = clock()
                response = client.post(
                    endpoint,
                    json={
                        "model": model,
                        "messages": [
                            {"role": "system", "content": prefix},
                            {"role": "user", "content": f"Audit question {index}."},
                        ],
                        "cache_salt": salt,
                        "stream": False,
                        "max_tokens": 8,
                    },
                )
                elapsed_ms = (clock() - started) * 1000.0
                response.raise_for_status()
                payload = response.json()
                cached = int(
                    payload.get("usage", {})
                    .get("prompt_tokens_details", {})
                    .get("cached_tokens", 0)
                )
                observations.append(
                    ProbeObservation(
                        label=label,  # type: ignore[arg-type]
                        elapsed_ms=elapsed_ms,
                        reported_hit=cached > 0,
                        cached_tokens=cached,
                    )
                )
    return evaluate_observations(observations)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True)
    parser.add_argument("--model", default="mock")
    parser.add_argument("--pairs", type=int, default=5)
    args = parser.parse_args()
    prefix = "Public audit prefix. " * 64
    report = probe_endpoint(args.url, model=args.model, prefix=prefix, pairs=args.pairs)
    print(json.dumps(report.model_dump(), indent=2))
    if not report.passed:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
