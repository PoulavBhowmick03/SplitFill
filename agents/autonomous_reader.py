"""An autonomous reader. It decides what to buy, under a budget, and shows why.

Given an ENS name for the gateway and a budget, the agent:

1. resolves the gateway and its payTo address from ENS,
2. lists the pools and checks each document against its content hash,
3. asks for a free quote on each pool and compares it with the standalone price,
4. buys only the reads that pass its rules, and signs only for the resolved payTo,
5. records every observation and decision in a trace.

The rules are plain code, so the trace is reproducible: the same offers give the same
decisions. `--dry-run` decides without signing anything.

    uv run --project sdk/python python agents/autonomous_reader.py \\
        --gateway-name splitfill.eth --budget 150000 --dry-run
"""

import argparse
import json
import os
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

import httpx
from eth_account import Account
from eth_hash.auto import keccak

from splitfill import (
    Client,
    PaymentPolicy,
    PendingOperation,
    ReadRequest,
    SettlementUnknown,
)
from splitfill.client import ProtocolError
from splitfill.identity import EnsResolver, attach_name, policy_for, sign_consent


@dataclass(frozen=True)
class Rules:
    """What the agent will and will not pay for. All amounts are USDC base units."""

    budget: int
    max_price: int = 100_000
    min_saving_pct: int = 30
    allow_founder: bool = False
    max_reads: int = 3


@dataclass(frozen=True)
class Offer:
    pool_id: str
    title: str
    price: int
    standalone: int
    index: int | None
    document_ok: bool

    @property
    def saving_pct(self) -> int:
        if self.standalone <= 0:
            return 0
        return max(0, (self.standalone - self.price) * 100 // self.standalone)


@dataclass(frozen=True)
class Decision:
    action: str  # "buy" or "skip"
    rule: str
    reason: str


def decide(offer: Offer, rules: Rules, remaining: int, reads_left: int) -> Decision:
    """The agent's policy. The first rule that fires decides."""
    if not offer.document_ok:
        return Decision("skip", "document", "the text does not match its content hash")
    if reads_left <= 0:
        return Decision("skip", "read limit", f"already made {rules.max_reads} reads")
    if offer.price > rules.max_price:
        return Decision(
            "skip",
            "price ceiling",
            f"{offer.price} is above my ceiling of {rules.max_price} per read",
        )
    if offer.price > remaining:
        return Decision(
            "skip", "budget", f"{offer.price} would exceed the {remaining} I have left"
        )
    if offer.index == 1 and not rules.allow_founder:
        return Decision(
            "skip",
            "founder",
            "I would be the first reader and pay the full price. "
            "I wait for someone else to warm the cache",
        )
    if offer.saving_pct < rules.min_saving_pct:
        return Decision(
            "skip",
            "saving",
            f"saves {offer.saving_pct}%, my minimum is {rules.min_saving_pct}%",
        )
    return Decision(
        "buy",
        "worth it",
        f"pays {offer.price} instead of {offer.standalone}, a {offer.saving_pct}% saving",
    )


def title_of(text: str) -> str:
    for line in text.splitlines():
        if line.strip():
            return line.strip()[:80]
    return "untitled"


def _int(value: object) -> int | None:
    try:
        return int(str(value))
    except ValueError:
        return None


@dataclass
class Agent:
    gateway: str
    name: str | None
    policy_args: dict
    rules: Rules
    task: str
    model: str
    key: bytes | str | None
    resolver: EnsResolver | None = None
    client_factory: Callable[[str], Client] = Client
    http: httpx.Client | None = None
    sleep: Callable[[float], None] = time.sleep
    dry_run: bool = False
    # Claim <label>.<gateway name> for this wallet before reading, so receipts show a verified name.
    claim_label: str | None = None
    ens_chain_id: int = 11155111
    trace: list[dict] = field(default_factory=list)

    def note(self, step: str, **fields: object) -> None:
        event = {
            "at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "step": step,
            **fields,
        }
        self.trace.append(event)
        detail = " ".join(f"{k}={v}" for k, v in fields.items() if k != "reason")
        reason = fields.get("reason")
        print(
            f"[{step}] {detail}" + (f"\n        because {reason}" if reason else ""),
            flush=True,
        )

    def run(self) -> dict:
        record = None
        if self.resolver is not None:
            record = self.resolver.resolve_gateway(self.gateway)
            endpoint = record.endpoint
            self.note(
                "resolve",
                name=self.gateway,
                endpoint=endpoint,
                pay_to=record.pay_to,
                reason="I pay only the address the ENS name resolves to, never the 402's own payTo",
            )
            policy = policy_for(
                record, max_amount=self.rules.budget, **self.policy_args
            )
        else:
            endpoint = self.gateway
            self.note(
                "resolve",
                endpoint=endpoint,
                reason="gateway given directly, no ENS check",
            )
            policy = PaymentPolicy(max_amount=self.rules.budget, **self.policy_args)

        http = self.http or httpx.Client(timeout=30)
        if self.claim_label and not self.dry_run and record is not None:
            self.claim(http, endpoint, policy.chain_id)
        spent = saved = reads = 0
        with self.client_factory(endpoint) as client:
            pools = client.pools(model=self.model)
            self.note("observe", pools=len(pools), model=self.model)
            offers: list[tuple[Offer, object]] = []
            for pool in pools:
                offer_quote = self.observe(client, http, endpoint, pool)
                if offer_quote is not None:
                    offers.append(offer_quote)
            # Cheapest first: a reader joining a warm pool beats one paying full price.
            offers.sort(key=lambda pair: pair[0].price)
            for offer, quote in offers:
                remaining = self.rules.budget - spent
                verdict = decide(
                    offer, self.rules, remaining, self.rules.max_reads - reads
                )
                self.note(
                    "decide",
                    pool=offer.pool_id[:12],
                    title=offer.title,
                    price=offer.price,
                    standalone=offer.standalone,
                    saving=f"{offer.saving_pct}%",
                    action=verdict.action,
                    rule=verdict.rule,
                    reason=verdict.reason,
                )
                if verdict.action != "buy" or self.dry_run:
                    if verdict.action == "buy" and self.dry_run:
                        self.note(
                            "dry-run",
                            pool=offer.pool_id[:12],
                            reason="would buy, but nothing is signed",
                        )
                    continue
                result = self.buy(client, policy, quote, offer)
                if result is not None:
                    spent += result["paid"]
                    saved += max(0, offer.standalone - result["paid"])
                    reads += 1
        summary = {
            "spent": spent,
            "saved_vs_standalone": saved,
            "reads": reads,
            "dry_run": self.dry_run,
        }
        self.note("summary", **summary)
        return {"summary": summary, "trace": self.trace}

    def claim(self, http: httpx.Client, endpoint: str, chain_id: int) -> None:
        """Sign an ENSIP-28 consent in this wallet and ask the registrar for the subname."""
        name = f"{self.claim_label}.{self.gateway}"
        consent = sign_consent(
            name,
            self.key,
            ens_chain_id=self.ens_chain_id,
            account_chain_id=chain_id,
            expires_at=int(time.time()) + 90 * 86_400,
        )
        # Registration sends about a dozen Sepolia transactions in turn, so it can take minutes.
        response = http.post(
            f"{endpoint}/claim-api/claim",
            timeout=300,
            json={
                "label": self.claim_label,
                "account": consent.account,
                "accountChainId": chain_id,
                "expiresAt": str(consent.expires_at),
                "signature": consent.signature,
            },
        )
        if response.status_code == 200:
            self.name = response.json()["name"]
            self.note(
                "claim",
                name=self.name,
                transactions=len(response.json().get("transactions", [])),
                reason="my wallet signed the consent itself, so the name proves this wallet is mine",
            )
        elif response.status_code == 400 and (
            "already claimed" in response.text or "taken" in response.text
        ):
            # A rerun, or a claim whose reply was lost. The gateway still checks the name on every read.
            self.name = name
            self.note(
                "claim",
                name=name,
                reason="already registered; I read under it and the gateway verifies it against ENS",
            )
        else:
            self.note(
                "claim",
                name=name,
                status=response.status_code,
                reason=f"the registrar said {response.text[:100]}; I read without a name",
            )

    def observe(
        self, client: Client, http: httpx.Client, endpoint: str, pool
    ) -> tuple[Offer, object] | None:
        root = endpoint.removesuffix("/v1/chat/completions")
        try:
            document = http.get(f"{root}/v1/pools/{pool.pool_id}/document").json()
            text = document["document"]
            ok = (
                "0x" + keccak(text.encode()).hex()
                == str(pool.content_hash).lower()
                == str(document["content_hash"]).lower()
            )
            request = ReadRequest(
                pool_id=pool.pool_id,
                model=self.model,
                question=self.task,
                max_tokens=64,
            )
            quote = client.quote(request)
        except (httpx.HTTPError, KeyError, ValueError, ProtocolError) as error:
            self.note(
                "observe",
                pool=pool.pool_id[:12],
                error=type(error).__name__,
                reason="could not get a quote",
            )
            return None
        accepted = quote.challenge.accepts[0]
        scope = accepted.extra.get("splitfill") or {}
        comparison = quote.comparison or {}
        offer = Offer(
            pool_id=pool.pool_id,
            title=title_of(text),
            price=int(accepted.amount),
            standalone=_int(comparison.get("standalone_prefix_price"))
            or int(accepted.amount),
            index=_int(scope.get("index")),
            document_ok=ok,
        )
        self.note(
            "observe",
            pool=pool.pool_id[:12],
            title=offer.title,
            document="hash verified" if ok else "HASH MISMATCH",
            price=offer.price,
            reader=offer.index,
        )
        return offer, quote

    def buy(
        self, client: Client, policy: PaymentPolicy, quote, offer: Offer
    ) -> dict | None:
        try:
            signed = client.sign(quote, policy, self.key)
        except ProtocolError as error:
            self.note(
                "buy",
                pool=offer.pool_id[:12],
                refused=str(error)[:120],
                reason="the quote does not match my payment policy, so I signed nothing",
            )
            return None
        if self.name:
            signed = attach_name(signed, self.name)
        operation: PendingOperation | None = None
        deadline = time.monotonic() + 180
        while True:
            try:
                result = (
                    client.resume(signed, operation)
                    if operation
                    else client.start(signed)
                )
            except SettlementUnknown:
                result = None
            except (ProtocolError, httpx.HTTPError) as error:
                self.note(
                    "buy",
                    pool=offer.pool_id[:12],
                    error=str(error)[:120],
                    reason="the purchase did not go through",
                )
                return None
            if isinstance(result, tuple):
                body, receipt = result
                paid = (
                    int(receipt.amount)
                    if getattr(receipt, "amount", None)
                    else offer.price
                )
                info = body.get("splitfill", {})
                self.note(
                    "buy",
                    pool=offer.pool_id[:12],
                    paid=paid,
                    reader=info.get("reader_index"),
                    verified_name=info.get("verified_name"),
                    cached_tokens=body.get("usage", {})
                    .get("prompt_tokens_details", {})
                    .get("cached_tokens"),
                    tx=getattr(receipt, "transaction", None),
                    answer=(body["choices"][0]["message"]["content"] or "")[
                        :100
                    ].replace("\n", " "),
                )
                return {"paid": paid}
            if isinstance(result, PendingOperation):
                operation = result
            if time.monotonic() > deadline:
                self.note(
                    "buy",
                    pool=offer.pool_id[:12],
                    reason="settlement did not confirm in time; the signed read is not retried",
                )
                return None
            self.sleep(3)


def load_key(args: argparse.Namespace) -> bytes | str:
    if args.key_file:
        return Path(args.key_file).read_text().strip()
    keystore = os.environ.get("SPLITFILL_BUYER_KEYSTORE")
    password = os.environ.get("SPLITFILL_BUYER_PASSWORD_FILE")
    if not keystore or not password:
        raise SystemExit(
            "give --key-file, or set SPLITFILL_BUYER_KEYSTORE and SPLITFILL_BUYER_PASSWORD_FILE"
        )
    return Account.decrypt(
        Path(keystore).read_text(), Path(password).read_text().splitlines()[0]
    )


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument(
        "--gateway-name", help="ENS name that resolves the gateway and its payTo"
    )
    target.add_argument("--gateway", help="Gateway URL, no ENS check")
    parser.add_argument(
        "--ens-rpc",
        default=os.environ.get(
            "SPLITFILL_ENS_RPC_URL", "https://ethereum-sepolia-rpc.publicnode.com"
        ),
    )
    parser.add_argument(
        "--agent-name", help="Your ENS subname, shown as verified on receipts"
    )
    parser.add_argument(
        "--claim",
        metavar="LABEL",
        help="Claim LABEL.<gateway name> for this wallet first",
    )
    parser.add_argument("--model", default="splitfill-a")
    parser.add_argument("--task", default="Summarize this document in one sentence.")
    parser.add_argument(
        "--budget",
        type=int,
        required=True,
        help="Most it may spend in total, USDC base units",
    )
    parser.add_argument(
        "--max-price", type=int, default=100_000, help="Ceiling per read"
    )
    parser.add_argument(
        "--min-saving",
        type=int,
        default=30,
        help="Skip pools that save less than this percent",
    )
    parser.add_argument(
        "--allow-founder",
        action="store_true",
        help="Also buy as the first reader at full price",
    )
    parser.add_argument("--max-reads", type=int, default=3)
    parser.add_argument("--key-file", help="File with a testnet private key (hex)")
    parser.add_argument(
        "--trace", type=Path, help="Write the decision trace here as JSON"
    )
    parser.add_argument("--dry-run", action="store_true", help="Decide, sign nothing")
    args = parser.parse_args()

    chain_id = int(os.environ.get("SPLITFILL_CHAIN_ID", "84532"))
    asset = os.environ.get(
        "SPLITFILL_USDC", "0x036CbD53842c5426634e7929541eC2318f3dCF7e"
    )
    rules = Rules(
        args.budget, args.max_price, args.min_saving, args.allow_founder, args.max_reads
    )
    resolver = EnsResolver.from_rpc(args.ens_rpc) if args.gateway_name else None
    agent = Agent(
        gateway=args.gateway_name or args.gateway,
        name=args.agent_name,
        policy_args={"chain_id": chain_id, "asset": asset}
        if resolver
        else {
            "chain_id": chain_id,
            "asset": asset,
            "recipient": os.environ["SPLITFILL_PAY_TO"],
        },
        rules=rules,
        task=args.task,
        model=args.model,
        key=None if args.dry_run else load_key(args),
        resolver=resolver,
        dry_run=args.dry_run,
        claim_label=args.claim,
    )
    outcome = agent.run()
    if args.trace:
        args.trace.write_text(json.dumps(outcome, indent=2) + "\n")


if __name__ == "__main__":
    main()
