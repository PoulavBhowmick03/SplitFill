"""Require the bearer key on every route of a public vLLM endpoint.

vLLM's `--api-key` guards only some path prefixes. Routes such as `/invocations`
still run completions without it. Load this with `--middleware vllm_auth.RequireKey`.
Only the health checks stay open.
"""

import hmac
import os

OPEN_PATHS = frozenset({"/health", "/ping"})


class RequireKey:
    def __init__(self, app) -> None:
        key = os.environ.get("VLLM_API_KEY")
        if not key:
            raise RuntimeError("VLLM_API_KEY is not set")
        self.app = app
        self.expected = f"Bearer {key}".encode()

    async def __call__(self, scope, receive, send) -> None:
        if scope["type"] == "lifespan" or (
            scope["type"] == "http"
            and scope["method"] in ("GET", "HEAD")
            and scope["path"] in OPEN_PATHS
        ):
            await self.app(scope, receive, send)
            return
        given = dict(scope.get("headers", [])).get(b"authorization", b"")
        if hmac.compare_digest(given, self.expected):
            await self.app(scope, receive, send)
            return
        if scope["type"] != "http":
            await send({"type": "websocket.close", "code": 1008})
            return
        await send(
            {
                "type": "http.response.start",
                "status": 401,
                "headers": [(b"content-type", b"application/json")],
            }
        )
        await send({"type": "http.response.body", "body": b'{"error":"unauthorized"}'})
