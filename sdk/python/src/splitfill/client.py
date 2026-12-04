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


class SettlementUnknown(RuntimeError):
    """Retain the original signed read and reconcile its outcome before paying again."""


class Pool(BaseModel):
    pool_id: Hash
    model: str
    template_version: str
    epoch: int
    readers_bucket: str
    content_hash: Hash | None = None


class ReadRequest(BaseModel):
    model_config = ConfigDict(frozen=True)
    pool_id: Hash
    model: str
    question: str = Field(min_length=1)
    max_tokens: int = Field(default=128, ge=1, le=1024)

    def body(self) -> dict:
        return {
            "model": self.model,
            "messages": [{"role": "user", "content": self.question}],
            "max_tokens": self.max_tokens,
        }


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
    name_proof: str | None = None


def _wire(response: httpx.Response, header: str, model: type[BaseModel]):
    try:
        return model.model_validate_json(
            base64.b64decode(response.headers[header], validate=True)
        )
    except (KeyError, binascii.Error, ValueError, ValidationError) as error:
        raise ProtocolError(f"invalid or missing {header}") from error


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
        self._clock = clock
        self._http = httpx.Client(transport=transport, timeout=45, trust_env=False)

    def __enter__(self) -> "Client":
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()

    def close(self) -> None:
        self._http.close()

    def pools(
        self, *, model: str | None = None, content_hash: str | None = None
    ) -> list[Pool]:
        params = {
            name: value
            for name, value in {"model": model, "content_hash": content_hash}.items()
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
        terms = next(
            (
                option
                for option in quote.challenge.accepts
                if option.network == f"eip155:{policy.chain_id}"
                and option.asset.lower() == policy.asset.lower()
                and option.payTo.lower() == policy.recipient.lower()
                and int(option.amount) <= policy.max_amount
                and option.extra.get("assetTransferMethod", "eip3009") == "eip3009"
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
            "resource": quote.challenge.resource,
            "accepted": terms.model_dump(),
            "payload": {
                "signature": "0x" + signature.signature.hex(),
                "authorization": authorization,
            },
        }
        proof = base64.b64encode(json.dumps(payload).encode()).decode()
        return SignedRead(
            quote.request,
            self._endpoint,
            SecretStr(proof),
            payer,
            terms.network,
            int(terms.amount),
        )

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
            if read.name_proof:
                headers["X-SplitFill-Name-Proof"] = read.name_proof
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
