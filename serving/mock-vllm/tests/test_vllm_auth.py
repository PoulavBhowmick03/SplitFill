import asyncio
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from vllm_auth import RequireKey  # noqa: E402


def status(method: str, path: str, authorization: str | None = None) -> int:
    sent: list[dict] = []

    async def inner(scope, receive, send) -> None:
        await send({"type": "http.response.start", "status": 200, "headers": []})

    async def send(message: dict) -> None:
        sent.append(message)

    headers = [(b"authorization", authorization.encode())] if authorization else []
    scope = {"type": "http", "method": method, "path": path, "headers": headers}
    asyncio.run(RequireKey(inner)(scope, None, send))
    return sent[0]["status"]


def test_only_health_checks_are_open(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("VLLM_API_KEY", "secret")
    assert status("GET", "/health") == 200
    for method, path in [
        ("POST", "/invocations"),
        ("POST", "/tokenize"),
        ("GET", "/metrics"),
        ("POST", "/health"),
    ]:
        assert status(method, path) == 401
        assert status(method, path, "Bearer wrong") == 401
        assert status(method, path, "Bearer secret") == 200


def test_missing_key_fails_closed(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("VLLM_API_KEY", raising=False)
    with pytest.raises(RuntimeError):
        RequireKey(None)
