# SplitFill Python SDK

Run `uv sync --locked` in this directory. Run `uv run --locked pytest` to test pool IDs and the payment client. Run `just e2e-local` from the repository root to exercise the SDK against the local gateway and Anvil.

## Pool IDs

Use `pool_id(model, document)` for a public document. The SDK trims Unicode whitespace from the ends of the document. It preserves interior whitespace and line endings. The model and template version use UTF-8 byte lengths for framing. Rust and Python share the vectors in `fixtures/canonicalization/pool-ids.json`.

Use `canonical_messages(document, question)` to see the document-first structure. For a gateway read, use `ReadRequest` with the pool ID, model, and question. The gateway inserts the registered document and its per-read reference.

## Payments

1. Use `Client.pools()` to discover the pool.
2. Pass a `ReadRequest` to `Client.quote()`.
3. Set a `PaymentPolicy` with the chain ID, token address, recipient, and maximum amount in atomic units.
4. Call `Client.sign(quote, policy, private_key)` to create one signed read.
5. Call `Client.submit(signed_read)` to send it and read the receipt.

If the client raises `SettlementUnknown`, retain the original signed read. When the gateway can reconcile the payment, submit that same signed read to retrieve its receipt. Keep the signed authorization private.

## Ask about a new document

`Client.find_pool(document, model=...)` hashes the canonical text and returns its pool, or `None`. It spends nothing.

`Client.sections(7702)` lists the operator's library pools for one EIP or ERC in reading order, and `Client.find_section(7702, "specification")` returns the matching ones (exact slug first, else a substring of the name). Each `Pool` from the library carries `pool.library` with the spec number, section, source and status. Both spend nothing.

`ReadRequest(..., cite=True)` asks the model to quote the lines it relied on. Every answer's `splitfill.citation` names the pool, epoch, content hash and document path (plus the spec, section and source for a library pool), and `splitfill.quotes` lists each quote with `found` after the gateway checks it against the document.

`Client.read_or_create(document, model, question, policy, private_key)` looks the text up. If it has no pool, it publishes it and reads as reader 1 at the full price. When the gateway offers it (a `kind: "publish_read"` quote), that is one payment of C + fee. Otherwise, for a gateway that answers 404, it pays the fee, waits for the pool to open, then buys the read. Either way it checks that the quote names this exact text, that cost and fee add up to the amount, and that the fee is at most `max_fee` (default `DEFAULT_MAX_PUBLISH_FEE`, 10000). It signs the publisher attestation itself. `policy.max_amount` bounds the fee and the read together. The result says `single_payment`. `Client.publish(...)` does only the publishing step.

A fee that is still confirming is never signed twice: the client resends the same signed request. If it still has no answer, it raises `SettlementUnknown`. If the fee was paid but the read was refused, it raises `ReadAfterPublishFailed` with the publication.

## Resume a paid read

The facilitated gateway supports `Client.start(signed_read)` and
`Client.resume(signed_read, operation)`. Store the original signed read before
the first submission. A `PendingOperation` includes an operation ID and status
path. Keep it with the signed read and resume with the same authorization.

If the response to `start` is lost, call it again with the original signed read.
The gateway returns the original operation or completed receipt. If the status
is unavailable, keep the operation for reconciliation before paying again.
