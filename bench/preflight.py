"""Check that the live demo will work, before you record it or open judging.

Every check reads only public state or one free quote. Nothing is signed or spent.

    just preflight                      # the public site
    SPLITFILL_SITE=http://127.0.0.1:18101 just preflight

Set VLLM_URL and VLLM_API_KEY (from .env) to also check that the GPU is awake.
Exit code 1 means at least one check failed.
"""

import base64
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request

SITE = os.environ.get("SPLITFILL_SITE", "https://www.splitfill.xyz").rstrip("/")
BASE_RPC = os.environ.get("SPLITFILL_RPC_URL", "https://sepolia.base.org")
FACILITATOR = os.environ.get(
    "SPLITFILL_FACILITATOR_URL", "https://x402.org/facilitator"
)
MIN_FACILITATOR_ETH = 0.002
MIN_OPERATOR_ETH = 0.005
results: list[tuple[str, str, str]] = []


def record(status: str, name: str, detail: str) -> None:
    results.append((status, name, detail))
    print(f"{status:<5} {name:<26} {detail}", flush=True)


def call(
    url: str, data: dict | None = None, headers: dict | None = None, timeout: int = 25
):
    body = json.dumps(data).encode() if data is not None else None
    # Some public endpoints turn away urllib's default User-Agent.
    request = urllib.request.Request(
        url,
        body,
        {
            "content-type": "application/json",
            "user-agent": "splitfill-preflight/1",
            **(headers or {}),
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, dict(response.headers), response.read()
    except urllib.error.HTTPError as error:
        return error.code, dict(error.headers), error.read()


def eth_balance(address: str) -> float:
    _, _, raw = call(
        BASE_RPC,
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "eth_getBalance",
            "params": [address, "latest"],
        },
    )
    return int(json.loads(raw)["result"], 16) / 1e18


def main() -> int:
    pools: list[dict] = []
    try:
        status, _, raw = call(f"{SITE}/v1/pools")
        pools = json.loads(raw).get("pools", []) if status == 200 else []
        if pools:
            record("PASS", "gateway lists pools", f"{len(pools)} pools at {SITE}")
        else:
            record(
                "FAIL",
                "gateway lists pools",
                f"HTTP {status}, no pools. Is the Fly machine up?",
            )
    except Exception as error:
        record("FAIL", "gateway lists pools", f"unreachable: {error}")

    pay_to = None
    if pools:
        try:
            status, headers, _ = call(
                f"{SITE}/v1/chat/completions",
                {
                    "model": pools[0]["model"],
                    "messages": [{"role": "user", "content": "hi"}],
                    "max_tokens": 4,
                },
                {"X-SplitFill-Pool": pools[0]["pool_id"]},
            )
            header = next(
                (v for k, v in headers.items() if k.lower() == "payment-required"), None
            )
            quote = json.loads(base64.b64decode(header)) if header else None
            if status == 402 and quote:
                accepted = quote["accepts"][0]
                pay_to = accepted["payTo"]
                record(
                    "PASS",
                    "gateway quotes a price",
                    f"{accepted['amount']} units to {pay_to[:10]}…",
                )
            else:
                record(
                    "FAIL",
                    "gateway quotes a price",
                    f"expected a 402 quote, got HTTP {status}",
                )
        except Exception as error:
            record("FAIL", "gateway quotes a price", str(error)[:120])

    try:
        status, _, raw = call(f"{FACILITATOR}/supported")
        signer = json.loads(raw)["signers"]["eip155:*"][0]
        balance = eth_balance(signer)
        if balance >= MIN_FACILITATOR_ETH:
            record(
                "PASS", "facilitator has gas", f"{signer[:10]}… holds {balance:.4f} ETH"
            )
        else:
            record(
                "FAIL",
                "facilitator has gas",
                f"{signer} holds {balance:.7f} ETH, so settlement fails. Send it Base Sepolia ETH",
            )
    except Exception as error:
        record(
            "FAIL",
            "facilitator has gas",
            f"could not read the facilitator: {str(error)[:100]}",
        )

    if pay_to:
        try:
            balance = eth_balance(pay_to)
            level = "PASS" if balance >= MIN_OPERATOR_ETH else "FAIL"
            record(
                level,
                "operator has gas",
                f"{pay_to[:10]}… holds {balance:.4f} ETH (anchors and registrations)",
            )
        except Exception as error:
            record("FAIL", "operator has gas", str(error)[:100])

    url, key = os.environ.get("VLLM_URL"), os.environ.get("VLLM_API_KEY")
    if url and key:
        try:
            status, _, _ = call(
                f"{url.rstrip('/')}/v1/models",
                headers={"Authorization": f"Bearer {key}"},
                timeout=12,
            )
            if status == 200:
                record("PASS", "GPU engine is awake", "the vLLM server answers")
            else:
                record(
                    "FAIL",
                    "GPU engine is awake",
                    f"HTTP {status}. Run just modal-warm (about 4 minutes)",
                )
        except Exception:
            record(
                "FAIL",
                "GPU engine is awake",
                "no answer, probably scaled to zero. Run just modal-warm",
            )
    else:
        record("SKIP", "GPU engine is awake", "set VLLM_URL and VLLM_API_KEY to check")

    try:
        status, _, raw = call(
            f"{SITE}/mcp", {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}
        )
        names = [t["name"] for t in json.loads(raw)["result"]["tools"]]
        level = "PASS" if "find_gateway" in names else "FAIL"
        record(level, "MCP endpoint", ", ".join(names))
    except Exception as error:
        record("FAIL", "MCP endpoint", str(error)[:100])

    try:
        status, _, raw = call(f"{SITE}/")
        level = "PASS" if status == 200 and b"SplitFill" in raw else "FAIL"
        record(level, "dashboard", f"HTTP {status}")
    except Exception as error:
        record("FAIL", "dashboard", str(error)[:100])

    if SITE.startswith("https://www.splitfill.xyz"):
        try:
            done = subprocess.run(
                ["just", "ens-check"], capture_output=True, text=True, timeout=180
            )
            tail = (done.stdout.strip().splitlines() or ["no output"])[-1]
            record(
                "PASS" if done.returncode == 0 else "FAIL",
                "ENS records (Sepolia)",
                tail[:100],
            )
        except Exception as error:
            record(
                "SKIP",
                "ENS records (Sepolia)",
                f"could not run just ens-check: {str(error)[:60]}",
            )
    else:
        record("SKIP", "ENS records (Sepolia)", "only checked for the public site")

    failed = [name for status, name, _ in results if status == "FAIL"]
    print()
    print(
        f"{len(failed)} failed" if failed else "all checks passed",
        "·",
        f"{len(results)} checks",
    )
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
