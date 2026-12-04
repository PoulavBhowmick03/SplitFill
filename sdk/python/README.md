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

## Resume a paid read

The facilitated gateway supports `Client.start(signed_read)` and
`Client.resume(signed_read, operation)`. Store the original signed read before
the first submission. A `PendingOperation` includes an operation ID and status
path. Keep it with the signed read and resume with the same authorization.

If the response to `start` is lost, call it again with the original signed read.
The gateway returns the original operation or completed receipt. If the status
is unavailable, keep the operation for reconciliation before paying again.
