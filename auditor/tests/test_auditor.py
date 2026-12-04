import json

import httpx

from splitfill_auditor import probe_endpoint


class FakeClock:
    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


def test_honest_provider_passes_audit() -> None:
    clock = FakeClock()

    def handle(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        warm = body["cache_salt"] == "splitfill-audit-warm"
        clock.advance(0.015 if warm else 0.120)
        cached = 128 if warm else 0
        return httpx.Response(
            200,
            json={
                "choices": [{"message": {"content": "ok"}}],
                "usage": {"prompt_tokens_details": {"cached_tokens": cached}},
            },
        )

    report = probe_endpoint(
        "http://127.0.0.1:8000",
        model="mock",
        prefix="word " * 128,
        pairs=4,
        transport=httpx.MockTransport(handle),
        clock=clock,
    )
    assert report.passed is True
    assert report.false_hit_rate == 0.0
    assert report.false_miss_rate == 0.0
    assert report.warm_median_ms < report.cold_median_ms


def test_dishonest_provider_fake_hit_fails_audit() -> None:
    clock = FakeClock()

    def handle(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        warm = body["cache_salt"] == "splitfill-audit-warm"
        clock.advance(0.015 if warm else 0.120)
        # Provider lies on cold requests, claiming cached_tokens > 0.
        return httpx.Response(
            200,
            json={
                "choices": [{"message": {"content": "ok"}}],
                "usage": {"prompt_tokens_details": {"cached_tokens": 128}},
            },
        )

    report = probe_endpoint(
        "http://127.0.0.1:8000",
        model="mock",
        prefix="word " * 128,
        pairs=4,
        transport=httpx.MockTransport(handle),
        clock=clock,
    )
    assert report.passed is False
    assert report.false_hit_rate == 0.5


def test_dishonest_provider_false_miss_fails_audit() -> None:
    clock = FakeClock()

    def handle(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        warm = body["cache_salt"] == "splitfill-audit-warm"
        clock.advance(0.015 if warm else 0.120)
        # Provider lies on warm requests, reporting 0 cached_tokens to force cold pricing.
        return httpx.Response(
            200,
            json={
                "choices": [{"message": {"content": "ok"}}],
                "usage": {"prompt_tokens_details": {"cached_tokens": 0}},
            },
        )

    report = probe_endpoint(
        "http://127.0.0.1:8000",
        model="mock",
        prefix="word " * 128,
        pairs=4,
        transport=httpx.MockTransport(handle),
        clock=clock,
    )
    assert report.passed is False
    assert report.false_miss_rate == 0.5
