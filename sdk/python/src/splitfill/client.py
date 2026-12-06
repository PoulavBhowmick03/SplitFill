"""Discovery and explicit quote/sign/submit for SplitFill exact payments."""

import base64
import binascii
import ipaddress
import json
import re
import secrets
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Annotated, Literal

import httpx
from eth_account import Account
from pydantic import BaseModel, ConfigDict, Field, SecretStr, ValidationError

from .canonical import canonical_document
from .publish import content_hash, pool_id_from_hash, publish_typed_data

Address = Annotated[str, Field(pattern=r"^0x[0-9a-fA-F]{40}$")]
Hash = Annotated[str, Field(pattern=r"^0x[0-9a-fA-F]{64}$")]
Amount = Annotated[str, Field(pattern=r"^[1-9][0-9]{0,77}$")]
TRANSFER = {
    "TransferWithAuthorization": [
        {"name": "from", "type": "address"},
        {"name": "to", "type": "address"},
        {"name": "value", "type": "uint256"},
        {"name": "validAfter", "type": "uint256"},
        {"name": "validBefore", "type": "uint256"},
        {"name": "nonce", "type": "bytes32"},
    ]
}


class ProtocolError(ValueError):
    """The gateway response does not satisfy the payment protocol."""


class InLibrary(ProtocolError):
    """The text is a spec the operator already serves as library section pools.

    Nothing was signed or paid. Read one of `sections` instead: each is a dict with
    pool_id, model, section, slug and source.
    """

    def __init__(self, data: dict):
        library = data.get("library") or {}
        super().__init__(
            f"{library.get('id', 'this spec')} is in the operator's library: "
            "read one of its section pools"
        )
        self.library = library
        self.sections: list[dict] = list(data.get("sections") or [])


def _in_library(response: httpx.Response) -> None:
    if response.status_code != 409:
        return
    try:
        data = response.json()
    except ValueError:
        return
    if isinstance(data, dict) and data.get("status") == "in_library":
        raise InLibrary(data)


class ReadAfterPublishFailed(ProtocolError):
    """The publish fee was paid and the pool exists, but the read was refused."""

    def __init__(self, message: str, publication: "Publication") -> None:
        super().__init__(message)
        self.publication = publication


class SettlementUnknown(RuntimeError):
    """Retain the original signed read and reconcile its outcome before paying again."""


# The highest publish fee read_or_create pays unless the caller sets max_fee: 0.01 USDC.
DEFAULT_MAX_PUBLISH_FEE = 10_000


class _NoSinglePayment(Exception):
    """The gateway does not offer one payment for publish and read. Nothing was signed."""


class Library(BaseModel):
    """A section of a public spec the operator published itself (reviewed)."""

    collection: str
    number: int
    id: str
    title: str
    section: str
    slug: str
    source: str
    status: str | None = None
    version: str | None = None
    position: int = 0
    reviewed: bool = True


class Pool(BaseModel):
    pool_id: Hash
    model: str
    template_version: str
    epoch: int
    readers_bucket: str
    content_hash: Hash | None = None
    library: Library | None = None


def _slug(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")


class ReadRequest(BaseModel):
    model_config = ConfigDict(frozen=True)
    pool_id: Hash
    model: str
    question: str = Field(min_length=1)
    max_tokens: int = Field(default=128, ge=1, le=1024)
    # Ask the model to quote the lines it relied on. The gateway checks each quote
    # against the document and reports it in splitfill.quotes.
    cite: bool = False

    def body(self) -> dict:
        body = {
            "model": self.model,
            "messages": [{"role": "user", "content": self.question}],
            "max_tokens": self.max_tokens,
        }
        if self.cite:
            body["splitfill"] = {"cite": True}
        return body


class Terms(BaseModel):
    model_config = ConfigDict(extra="allow", frozen=True)
    scheme: Literal["exact"]
    network: str = Field(pattern=r"^eip155:[1-9][0-9]{0,31}$")
    amount: Amount
    asset: Address
    payTo: Address
    maxTimeoutSeconds: int = Field(ge=1, le=86_400)
    extra: dict


class Challenge(BaseModel):
    model_config = ConfigDict(frozen=True)
    x402Version: Literal[2]
    resource: dict
    accepts: tuple[Terms, ...]


class Receipt(BaseModel):
    model_config = ConfigDict(extra="allow", frozen=True)
    success: Literal[True]
    network: str
    transaction: Hash
    payer: Address
    amount: Amount | None = None


class PendingOperation(BaseModel):
    model_config = ConfigDict(frozen=True)
    status: Literal["confirming"]
    operation_id: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
    status_url: str


class Publication(BaseModel):
    """The result of `Client.publish`.

    fee_paid is None when a fee was signed but this call cannot tell whether it
    settled. fee_signed is what the wallet authorized, so budget against it.
    """

    model_config = ConfigDict(frozen=True)
    pool_id: Hash
    content_hash: str
    model: str
    created: bool
    fee_paid: int | None
    fee_signed: int = 0
    next_reader: int | None = None
    receipt: "Receipt | None" = None
    transactions: dict[str, str] | None = None


class PaymentPolicy(BaseModel):
    model_config = ConfigDict(frozen=True)
    chain_id: int = Field(gt=0)
    asset: Address
    recipient: Address
    max_amount: int = Field(gt=0, lt=2**256)


@dataclass(frozen=True)
class Quote:
    request: ReadRequest
    endpoint: str
    challenge: Challenge
    comparison: dict | None = None


@dataclass(frozen=True)
class SignedRead:
    request: ReadRequest
    endpoint: str
    proof: SecretStr
    payer: str
    network: str
    amount: int
    name: str | None = None


def _wire(response: httpx.Response, header: str, model: type[BaseModel]):
    try:
        return model.model_validate_json(
            base64.b64decode(response.headers[header], validate=True)
        )
    except (KeyError, binascii.Error, ValueError, ValidationError) as error:
        raise ProtocolError(f"invalid or missing {header}") from error


def _detail(response: httpx.Response) -> str:
    try:
        data = response.json()
    except ValueError:
        return response.text[:200]
    return str(data.get("error") or data.get("detail") or data)[:200]


def _gateway_url(address: str) -> httpx.URL:
    url = httpx.URL(address)
    host = url.host
    try:
        local = ipaddress.ip_address(host).is_loopback
    except ValueError:
        local = host == "localhost"
    if not host or url.username or url.password or url.query or url.fragment:
        raise ValueError(
            "expected a gateway URL without credentials, query, or fragment"
        )
    if url.scheme != "https" and not (url.scheme == "http" and local):
        raise ValueError("use HTTPS or loopback HTTP for SplitFill")
    return url


class Client:
    """Owns an HTTP transport. Use a context manager to close it."""

    def __init__(
        self,
        gateway: str,
        *,
        transport: httpx.BaseTransport | None = None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        root = _gateway_url(gateway)
        self._root = str(root).rstrip("/")
        self._endpoint = self._root + "/v1/chat/completions"
        self._pools = self._root + "/v1/pools"
        self._clock = clock
        self._http = httpx.Client(transport=transport, timeout=45, trust_env=False)

    def __enter__(self) -> "Client":
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()

    def close(self) -> None:
        self._http.close()

    def pools(
        self,
        *,
        model: str | None = None,
        content_hash: str | None = None,
        eip: int | None = None,
    ) -> list[Pool]:
        params = {
            name: value
            for name, value in {
                "model": model,
                "content_hash": content_hash,
                "eip": eip,
            }.items()
            if value is not None
        }
        response = self._http.get(self._root + "/v1/pools", params=params)
        response.raise_for_status()
        pools = [Pool.model_validate(item) for item in response.json()["pools"]]
        return [
            pool
            for pool in pools
            if (model is None or pool.model == model)
            and (
                content_hash is None
                or (pool.content_hash or "").lower() == content_hash.lower()
            )
            and (
                eip is None or (pool.library is not None and pool.library.number == eip)
            )
        ]

    def quote(self, request: ReadRequest) -> Quote:
        response = self._http.post(
            self._endpoint,
            json=request.body(),
            headers={"X-SplitFill-Pool": request.pool_id},
        )
        if response.status_code != 402:
            raise ProtocolError(
                f"expected payment quote, received HTTP {response.status_code}"
            )
        challenge = _wire(response, "PAYMENT-REQUIRED", Challenge)
        if challenge.resource.get("url") != self._endpoint:
            raise ProtocolError("quote resource URL differs from the request URL")
        try:
            comparison = response.json()
        except ValueError:
            comparison = None
        return Quote(
            request,
            self._endpoint,
            challenge,
            comparison if isinstance(comparison, dict) else None,
        )

    def sign(
        self, quote: Quote, policy: PaymentPolicy, private_key: bytes | str
    ) -> SignedRead:
        if (
            quote.endpoint != self._endpoint
            or quote.challenge.resource.get("url") != self._endpoint
        ):
            raise ProtocolError("quote belongs to another endpoint")
        proof, payer, terms = self._authorize(
            quote.challenge, policy, private_key, policy.max_amount
        )
        return SignedRead(
            quote.request,
            self._endpoint,
            SecretStr(proof),
            payer,
            terms.network,
            int(terms.amount),
        )

    def _authorize(
        self,
        challenge: Challenge,
        policy: PaymentPolicy,
        private_key: bytes | str,
        max_amount: int,
        kind: str | None = None,
    ) -> tuple[str, str, Terms]:
        """Sign the EIP-3009 option that matches the policy, at most max_amount."""
        terms = next(
            (
                option
                for option in challenge.accepts
                if option.network == f"eip155:{policy.chain_id}"
                and option.asset.lower() == policy.asset.lower()
                and option.payTo.lower() == policy.recipient.lower()
                and int(option.amount) <= max_amount
                and option.extra.get("assetTransferMethod", "eip3009") == "eip3009"
                and (
                    kind is None
                    or (option.extra.get("splitfill") or {}).get("kind") == kind
                )
            ),
            None,
        )
        if terms is None:
            raise ProtocolError("no payment option matches the approved policy")
        name, version = (terms.extra.get(field) for field in ("name", "version"))
        if (
            not isinstance(name, str)
            or not name
            or not isinstance(version, str)
            or not version
        ):
            raise ProtocolError("missing token EIP-712 domain")
        payer = Account.from_key(private_key).address
        now = int(self._clock())
        metadata = terms.extra.get("splitfill")
        prefix = metadata.get("noncePrefix") if isinstance(metadata, dict) else None
        expiry = now + terms.maxTimeoutSeconds
        nonce = "0x" + secrets.token_hex(32)
        if prefix is not None:
            deadline = metadata.get("quoteExpiresAt")
            if (
                not isinstance(prefix, str)
                or len(prefix) != 34
                or not prefix.startswith("0x")
                or type(deadline) is not int
                or not now < deadline <= expiry
            ):
                raise ProtocolError("missing, malformed, or expired scoped quote")
            try:
                bytes.fromhex(prefix[2:])
            except ValueError as error:
                raise ProtocolError("invalid scoped quote nonce") from error
            expiry = deadline
            nonce = prefix + secrets.token_hex(16)
        authorization = {
            "from": payer,
            "to": terms.payTo,
            "value": terms.amount,
            "validAfter": str(max(0, now - 5)),
            "validBefore": str(expiry),
            "nonce": nonce,
        }
        signature = Account.sign_typed_data(
            private_key,
            domain_data={
                "name": name,
                "version": version,
                "chainId": policy.chain_id,
                "verifyingContract": terms.asset,
            },
            message_types=TRANSFER,
            message_data=authorization,
        )
        payload = {
            "x402Version": 2,
            "resource": challenge.resource,
            "accepted": terms.model_dump(),
            "payload": {
                "signature": "0x" + signature.signature.hex(),
                "authorization": authorization,
            },
        }
        return base64.b64encode(json.dumps(payload).encode()).decode(), payer, terms

    # ----- publishing ----------------------------------------------------

    def sections(self, eip: int, *, model: str | None = None) -> list[Pool]:
        """The library pools of one EIP or ERC, in reading order. Spends nothing."""
        pools = self.pools(model=model, eip=eip)
        return sorted(pools, key=lambda pool: (pool.model, pool.library.position))

    def find_section(
        self, eip: int, section: str, *, model: str | None = None
    ) -> list[Pool]:
        """Library pools of one spec whose section matches `section`: an exact slug
        first, else every section whose name or slug contains it. Spends nothing."""
        pools = self.sections(eip, model=model)
        wanted = _slug(section)
        if not wanted:
            return []
        exact = [pool for pool in pools if pool.library.slug == wanted]
        if exact:
            return exact
        return [
            pool
            for pool in pools
            if wanted in pool.library.slug
            or section.strip().lower() in pool.library.section.lower()
        ]

    def find_pool(self, document: str, *, model: str | None = None) -> Pool | None:
        """The pool for this public text, if the gateway has one. Spends nothing."""
        content = content_hash(canonical_document(document))
        pools = self.pools(model=model, content_hash=content)
        return pools[0] if pools else None

    def publish(
        self,
        document: str,
        model: str,
        policy: PaymentPolicy,
        private_key: bytes | str,
        *,
        source: str | None = None,
        attestation_seconds: int = 30 * 24 * 3600,
        wait_seconds: float = 90,
        sleep: Callable[[float], None] = time.sleep,
        max_fee: int | None = None,
    ) -> Publication:
        """Open a pool for public text: pay the publish fee once, or find it exists.

        The fee is at most policy.max_amount and goes to policy.recipient. The
        attestation is built here from the text, never copied from the gateway.
        """
        canonical = canonical_document(document)
        content = content_hash(canonical)
        expected = pool_id_from_hash(model, content)
        body = {"document": canonical, "model": model}
        if source is not None:
            body["source"] = source
        response = self._http.post(self._pools, json=body)
        _in_library(response)
        if response.status_code == 200:
            return self._existing(response, expected)
        if response.status_code != 402:
            raise ProtocolError(
                f"expected a publish quote, received HTTP {response.status_code}: "
                f"{_detail(response)}"
            )
        challenge = _wire(response, "PAYMENT-REQUIRED", Challenge)
        if challenge.resource.get("url") != self._pools:
            raise ProtocolError(
                "publish quote resource URL differs from the request URL"
            )
        for option in challenge.accepts:
            scope = option.extra.get("splitfill") or {}
            if scope.get("kind") == "publish" and (
                str(scope.get("poolId", "")).lower() != expected
                or str(scope.get("contentHash", "")).lower() != content
                or scope.get("model") != model
            ):
                raise ProtocolError("publish quote names another document")
        limit = (
            policy.max_amount if max_fee is None else min(max_fee, policy.max_amount)
        )
        proof, payer, terms = self._authorize(
            challenge, policy, private_key, limit, kind="publish"
        )
        attestation = base64.b64encode(
            json.dumps(
                self._attestation(
                    policy, private_key, content, payer, attestation_seconds
                )
            ).encode()
        ).decode()
        headers = {"PAYMENT-SIGNATURE": proof, "X-SplitFill-Attestation": attestation}
        deadline = time.monotonic() + wait_seconds
        while True:
            # Resending the same signed request resumes it. It never charges twice.
            try:
                response = self._http.post(self._pools, json=body, headers=headers)
            except httpx.TransportError:
                response = None
            if response is not None and response.status_code == 201:
                published = response.json()
                pool = published.get("pool") or {}
                if str(pool.get("pool_id", "")).lower() != expected:
                    raise SettlementUnknown(
                        "the gateway listed another pool after the fee"
                    )
                return Publication(
                    pool_id=expected,
                    content_hash=content,
                    model=model,
                    created=True,
                    fee_paid=int(terms.amount),
                    fee_signed=int(terms.amount),
                    receipt=_wire(response, "PAYMENT-RESPONSE", Receipt),
                    transactions=published.get("transactions"),
                )
            if response is not None and response.status_code == 200:
                try:
                    existing = self._existing(response, expected)
                except ProtocolError as error:
                    raise SettlementUnknown(str(error)) from error
                # Ours finished while we waited, or someone else's did first.
                return existing.model_copy(
                    update={"fee_paid": None, "fee_signed": int(terms.amount)}
                )
            if response is not None and response.status_code not in (202, 503):
                raise ProtocolError(
                    f"publish refused with HTTP {response.status_code}: {_detail(response)}"
                )
            if time.monotonic() + 3 > deadline:
                raise SettlementUnknown(
                    "the publish fee is signed but the pool is not listed yet; "
                    "resend the same request later instead of paying again"
                )
            sleep(3)

    def _attestation(
        self,
        policy: PaymentPolicy,
        private_key: bytes | str,
        content: str,
        payer: str,
        seconds: int,
    ) -> dict:
        """The publisher's signed statement, built from the text, never from the gateway."""
        expires_at = int(self._clock()) + seconds
        signed = Account.sign_typed_data(
            private_key,
            full_message=publish_typed_data(
                policy.chain_id, content, payer, expires_at
            ),
        )
        return {
            "publisher": payer,
            "contentHash": content,
            "expiresAt": expires_at,
            "signature": "0x" + signed.signature.hex(),
        }

    def _publish_read(
        self,
        document: str,
        model: str,
        question: str,
        policy: PaymentPolicy,
        private_key: bytes | str,
        *,
        source: str | None,
        max_tokens: int,
        max_fee: int,
        wait_seconds: float,
        sleep: Callable[[float], None],
    ) -> dict | None:
        """Publish and read as reader 1 in one payment of C + fee.

        Raises _NoSinglePayment if the gateway does not offer it, and returns None if
        the pool exists after all. Nothing is signed in either case.
        """
        canonical = canonical_document(document)
        content = content_hash(canonical)
        expected = pool_id_from_hash(model, content)
        spec = {"document": canonical, "model": model}
        if source is not None:
            spec["source"] = source
        body = {
            "model": model,
            "messages": [{"role": "user", "content": question}],
            "max_tokens": max_tokens,
            "splitfill": {"publish": spec},
        }
        response = self._http.post(self._endpoint, json=body)
        _in_library(response)
        if response.status_code in (404, 405):
            # A gateway from before one-payment publishing has no such route.
            raise _NoSinglePayment
        if response.status_code != 402:
            raise ProtocolError(
                f"expected a publish and read quote, received HTTP "
                f"{response.status_code}: {_detail(response)}"
            )
        challenge = _wire(response, "PAYMENT-REQUIRED", Challenge)
        if challenge.resource.get("url") != self._endpoint:
            raise ProtocolError("quote resource URL differs from the request URL")
        options = [
            option
            for option in challenge.accepts
            if (option.extra.get("splitfill") or {}).get("kind") == "publish_read"
        ]
        if not options:
            # The pool appeared meanwhile: this is the normal quote for reader n.
            return None
        for option in options:
            scope = option.extra["splitfill"]
            try:
                cost, fee = int(scope["cost"]), int(scope["fee"])
            except (KeyError, TypeError, ValueError) as error:
                raise ProtocolError(
                    "publish and read quote omits its cost or fee"
                ) from error
            if (
                str(scope.get("poolId", "")).lower() != expected
                or str(scope.get("contentHash", "")).lower() != content
                or scope.get("model") != model
                or str(scope.get("index")) != "1"
            ):
                raise ProtocolError("publish and read quote names another document")
            if cost < 1 or fee < 1 or cost + fee != int(option.amount):
                raise ProtocolError("publish and read quote does not add up to C + fee")
            if fee > max_fee:
                raise ProtocolError(
                    f"publish fee {fee} is above the approved ceiling {max_fee}"
                )
        proof, payer, terms = self._authorize(
            challenge, policy, private_key, policy.max_amount, kind="publish_read"
        )
        total = int(terms.amount)
        fee = int(terms.extra["splitfill"]["fee"])
        signed_body = json.loads(json.dumps(body))
        signed_body["splitfill"]["publish"]["attestation"] = self._attestation(
            policy, private_key, content, payer, 30 * 24 * 3600
        )
        headers = {"PAYMENT-SIGNATURE": proof}
        deadline = time.monotonic() + wait_seconds
        while True:
            # Resending the same signed request resumes it. It never charges twice.
            try:
                response = self._http.post(
                    self._endpoint, json=signed_body, headers=headers
                )
            except httpx.TransportError:
                response = None
            if response is not None and response.status_code == 200:
                break
            if response is not None and response.status_code == 402:
                # Someone published the text after our quote. The gateway answered with
                # the normal quote before charging anything.
                return None
            if response is not None and response.status_code not in (202, 502, 503):
                raise ProtocolError(
                    f"publish and read refused with HTTP {response.status_code}: "
                    f"{_detail(response)}"
                )
            if time.monotonic() + 3 > deadline:
                raise SettlementUnknown(
                    "one payment for publish and read is signed but not finished; "
                    "resend the same request later instead of paying again"
                )
            sleep(3)
        try:
            receipt = _wire(response, "PAYMENT-RESPONSE", Receipt)
            output = response.json()
        except (ProtocolError, ValueError) as error:
            raise SettlementUnknown("gateway returned an invalid receipt") from error
        if (
            receipt.network != terms.network
            or receipt.payer.lower() != payer.lower()
            or receipt.amount is None
            or int(receipt.amount) != total
            or not isinstance(output, dict)
            or str((output.get("splitfill") or {}).get("pool_id", "")).lower()
            != expected
        ):
            raise SettlementUnknown("receipt does not match the signed payment")
        splitfill = output["splitfill"]
        published = splitfill.get("published") or {}
        return {
            "pool_id": expected,
            "published": True,
            "single_payment": True,
            "publish_fee": fee,
            "publish_transactions": published.get("transactions"),
            "read_paid": total - fee,
            "spent": total,
            "answer": output["choices"][0]["message"]["content"],
            "receipt": receipt,
            "splitfill": splitfill,
        }

    def _existing(self, response: httpx.Response, expected: str) -> "Publication":
        data = response.json()
        if (
            data.get("status") != "exists"
            or str(data.get("pool_id", "")).lower() != expected
        ):
            raise ProtocolError("gateway named another pool for this document")
        return Publication(
            pool_id=expected,
            content_hash=str(data.get("content_hash", "")).lower(),
            model=str(data.get("model", "")),
            created=False,
            fee_paid=0,
            next_reader=data.get("next_reader"),
        )

    def read_or_create(
        self,
        document: str,
        model: str,
        question: str,
        policy: PaymentPolicy,
        private_key: bytes | str,
        *,
        source: str | None = None,
        max_tokens: int = 128,
        wait_seconds: float = 90,
        sleep: Callable[[float], None] = time.sleep,
        max_fee: int = DEFAULT_MAX_PUBLISH_FEE,
    ) -> dict:
        """Look up the text, publish it if it is new, then buy one read.

        policy.max_amount bounds everything this call spends: the publish fee
        plus the read. A founder reads first, so it pays the full prefill price.
        The fee is at most max_fee. If the gateway offers it, the fee and the read
        are one payment of C + fee; otherwise the fee and the read are paid apart.
        """
        pool = self.find_pool(document, model=model)
        if pool is None:
            try:
                done = self._publish_read(
                    document,
                    model,
                    question,
                    policy,
                    private_key,
                    source=source,
                    max_tokens=max_tokens,
                    max_fee=max_fee,
                    wait_seconds=wait_seconds,
                    sleep=sleep,
                )
            except _NoSinglePayment:
                done = None
            else:
                if done is not None:
                    return done
                # The pool exists after all. Read it as reader n, with no fee.
                pool = self.find_pool(document, model=model)
        publication: Publication | None = None
        spent = 0
        if pool is None:
            publication = self.publish(
                document,
                model,
                policy,
                private_key,
                source=source,
                wait_seconds=wait_seconds,
                sleep=sleep,
                max_fee=max_fee,
            )
            spent = publication.fee_signed
            pool_id = publication.pool_id
        else:
            pool_id = pool.pool_id
        left = policy.max_amount - spent
        request = ReadRequest(
            pool_id=pool_id, model=model, question=question, max_tokens=max_tokens
        )
        try:
            if left < 1:
                raise ProtocolError("the publish fee used the whole budget")
            quote = self.quote(request)
            signed = self.sign(
                quote, policy.model_copy(update={"max_amount": left}), private_key
            )
        except ProtocolError as error:
            if publication is None or not publication.fee_signed:
                raise
            raise ReadAfterPublishFailed(
                f"published {pool_id}, but no read was bought: {error}", publication
            ) from error
        deadline = time.monotonic() + wait_seconds
        operation: PendingOperation | None = None
        while True:
            try:
                outcome = (
                    self.resume(signed, operation) if operation else self.start(signed)
                )
            except SettlementUnknown:
                outcome = None
            if outcome is not None and not isinstance(outcome, PendingOperation):
                output, receipt = outcome
                break
            if isinstance(outcome, PendingOperation):
                operation = outcome
            if time.monotonic() + 4 > deadline:
                raise SettlementUnknown(
                    "the read is signed but has not settled; resume it before paying again"
                )
            sleep(4)
        return {
            "pool_id": pool_id,
            "published": publication is not None and publication.created,
            "single_payment": False,
            "publish_fee": publication.fee_signed if publication else 0,
            "publish_transactions": publication.transactions if publication else None,
            "read_paid": signed.amount,
            "spent": spent + signed.amount,
            "answer": output["choices"][0]["message"]["content"],
            "receipt": receipt,
            "splitfill": output.get("splitfill"),
        }

    def submit(self, read: SignedRead) -> tuple[dict, Receipt]:
        return self._completion(read, self._submit_response(read, prefer_async=False))

    def start(self, read: SignedRead) -> PendingOperation | tuple[dict, Receipt]:
        """Start settlement or recover the original operation after a lost response."""
        return self._operation_result(
            read, self._submit_response(read, prefer_async=True)
        )

    def resume(
        self, read: SignedRead, operation: PendingOperation
    ) -> PendingOperation | tuple[dict, Receipt]:
        """Read the current status with the original signed authorization."""
        self._check_operation(read, operation)
        try:
            response = self._http.get(
                self._root + operation.status_url,
                headers={"PAYMENT-SIGNATURE": read.proof.get_secret_value()},
            )
        except httpx.RequestError as error:
            raise SettlementUnknown("operation status unavailable") from error
        if response.status_code == 404:
            raise SettlementUnknown("gateway could not locate the retained operation")
        result = self._operation_result(read, response)
        if isinstance(result, PendingOperation) and result != operation:
            raise SettlementUnknown("gateway changed the pending operation")
        return result

    def _check_operation(self, read: SignedRead, operation: PendingOperation) -> None:
        prefix = f"/v1/pools/{read.request.pool_id}/operations/"
        suffix = operation.status_url.removeprefix(prefix)
        if (
            read.endpoint != self._endpoint
            or suffix == operation.status_url
            or re.fullmatch(r"[1-9][0-9]*/" + operation.operation_id, suffix) is None
        ):
            raise ProtocolError("operation URL does not match the signed request")

    def _submit_response(
        self, read: SignedRead, *, prefer_async: bool
    ) -> httpx.Response:
        if read.endpoint != self._endpoint:
            raise ProtocolError("signed read belongs to another endpoint")
        headers = {
            "X-SplitFill-Pool": read.request.pool_id,
            "PAYMENT-SIGNATURE": read.proof.get_secret_value(),
        }
        if read.name:
            headers["X-SplitFill-Name"] = read.name
        if prefer_async:
            headers["Prefer"] = "respond-async"
        try:
            return self._http.post(
                self._endpoint, json=read.request.body(), headers=headers
            )
        except httpx.RequestError as error:
            raise SettlementUnknown(
                "payment request did not return a receipt"
            ) from error

    def _operation_result(
        self, read: SignedRead, response: httpx.Response
    ) -> PendingOperation | tuple[dict, Receipt]:
        if response.status_code == 202:
            try:
                operation = PendingOperation.model_validate_json(response.content)
                self._check_operation(read, operation)
                return operation
            except ValueError as error:
                raise SettlementUnknown(
                    "gateway returned an invalid operation response"
                ) from error
        return self._completion(read, response)

    def _completion(
        self, read: SignedRead, response: httpx.Response
    ) -> tuple[dict, Receipt]:
        if response.status_code >= 500:
            raise SettlementUnknown(
                f"payment outcome unknown after HTTP {response.status_code}"
            )
        response.raise_for_status()
        try:
            receipt = _wire(response, "PAYMENT-RESPONSE", Receipt)
            paid = receipt.amount
            if (
                receipt.network != read.network
                or receipt.payer.lower() != read.payer.lower()
            ):
                raise ProtocolError(
                    "receipt does not match the signed reader or network"
                )
            if paid is not None and int(paid) != read.amount:
                raise ProtocolError("receipt does not match the signed amount")
            output = response.json()
            if not isinstance(output, dict):
                raise ProtocolError("completion must be a JSON object")
        except (ValueError, ValidationError) as error:
            raise SettlementUnknown(
                "gateway returned an invalid payment receipt"
            ) from error
        return output, receipt
