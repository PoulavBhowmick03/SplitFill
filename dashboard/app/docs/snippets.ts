// Snippets shown on /docs. Kept in one place so a test can check that the Python
// parses and that every name it imports exists in the SDK.
export const GATEWAY = "https://splitfill-market.vercel.app";
export const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";

export const curlPools = `curl -s ${GATEWAY}/v1/pools | jq`;

export const curlQuote = `POOL=0x...   # a pool_id from the list above
curl -si ${GATEWAY}/v1/chat/completions \\
  -H "X-SplitFill-Pool: $POOL" \\
  -H "content-type: application/json" \\
  -d '{"model":"splitfill-a","messages":[{"role":"user","content":"What changed in fare revenue?"}]}' \\
  | tr -d '\\r' | awk 'tolower($1)=="payment-required:" {print $2}' | base64 -d | jq`;

export const pythonPay = `import os

from splitfill import Client, PaymentPolicy, ReadRequest

USDC = "${USDC}"  # Base Sepolia
PAY_TO = "0x..."  # the address the gateway asks to be paid at

with Client("${GATEWAY}") as client:
    pool = client.pools(model="splitfill-a")[0]
    quote = client.quote(
        ReadRequest(
            pool_id=pool.pool_id,
            model=pool.model,
            question="What changed in fare revenue?",
        )
    )
    policy = PaymentPolicy(
        chain_id=84532, asset=USDC, recipient=PAY_TO, max_amount=100_000
    )
    signed = client.sign(quote, policy, os.environ["READER_KEY"])
    answer, receipt = client.submit(signed)
    print(answer["choices"][0]["message"]["content"])
    print("paid", receipt.amount, "in", receipt.transaction)`;

export const pythonEns = `import os

from splitfill import Client, ReadRequest
from splitfill.client import ProtocolError
from splitfill.identity import EnsResolver, attach_name, policy_for

USDC = "${USDC}"  # Base Sepolia

# 1. Find the gateway by name. Nothing is hard-coded: the endpoint and the
#    address to pay both come from ENS on Sepolia.
resolver = EnsResolver.from_rpc("https://ethereum-sepolia-rpc.publicnode.com")
gateway = resolver.resolve_gateway("splitfill.eth")

# 2. The policy takes its recipient from the name, not from the 402.
policy = policy_for(gateway, chain_id=84532, asset=USDC, max_amount=100_000)

with Client(gateway.endpoint) as client:
    pool = client.pools(model="splitfill-a")[0]
    quote = client.quote(
        ReadRequest(pool_id=pool.pool_id, model=pool.model, question="Summarize the filing.")
    )
    try:
        signed = client.sign(quote, policy, os.environ["READER_KEY"])
    except ProtocolError:
        # The quote asked for a different payTo than the name resolves to.
        raise SystemExit("refusing to pay: the gateway does not match its ENS name")

    # 3. Optional: claim your own name so the receipt shows it as verified.
    signed = attach_name(signed, "reader-1.splitfill.eth")
    answer, receipt = client.submit(signed)
    print(answer.get("splitfill", {}).get("verified_name"))`;

/** Python snippets, checked by test/docs.test.mjs. */
export const pythonSnippets = { pythonPay, pythonEns };
