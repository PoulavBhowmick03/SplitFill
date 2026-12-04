"""Check the pending-payment age on a private SplitFill gateway."""

import argparse
import ipaddress
import json
import os

import httpx


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--threshold-seconds", type=int, required=True)
    args = parser.parse_args()
    if args.threshold_seconds < 1:
        parser.error("--threshold-seconds must be positive")
    try:
        token = os.environ["SPLITFILL_MARKET_ADMIN_TOKEN"]
        origin = httpx.URL(os.environ["SPLITFILL_OPERATOR_GATEWAY"])
        # Keep the operator credential on the gateway host.
        if (
            origin.scheme != "http"
            or not ipaddress.ip_address(origin.host).is_loopback
            or origin.port is None
            or origin.path != "/"
            or origin.username
            or origin.password
            or origin.query
            or origin.fragment
        ):
            raise ValueError("expected a loopback gateway origin")
        response = httpx.get(
            origin.join("/v1/operator/status"),
            headers={"Authorization": f"Bearer {token}"},
            timeout=4,
            trust_env=False,
            follow_redirects=False,
        )
        status = response.raise_for_status().json()
        pending = status["pending"]
        age = status["oldest_pending_seconds"]
        if type(pending) is not int or type(age) is not int or pending < 0 or age < 0:
            raise ValueError("invalid queue metrics")
    except (httpx.HTTPError, httpx.InvalidURL, KeyError, TypeError, ValueError):
        print(json.dumps({"status": "unavailable"}))
        return 2

    firing = pending > 0 and age >= args.threshold_seconds
    print(
        json.dumps(
            {
                "status": "firing" if firing else "ok",
                "pending": pending,
                "oldest_pending_seconds": age,
                "threshold_seconds": args.threshold_seconds,
            }
        )
    )
    return int(firing)


if __name__ == "__main__":
    raise SystemExit(main())
