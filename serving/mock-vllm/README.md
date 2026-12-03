# Local vLLM simulator

Run `just mock-up` from the repository root. HTTP listens on port 8001. KV events use the `kv` topic on port 5557.

The simulator splits text on whitespace and stores 16-token cache blocks. It chains the block hashes from a salt and evicts the least recently used blocks. The response delay depends on the number of uncached tokens. The simulator returns a fixed answer and counts the cache hits in `usage.prompt_tokens_details.cached_tokens`.

KV events contain synthetic hashes and token values. Use the simulator to test request routing and cache reuse. Use real vLLM to measure tokenization, KV event compatibility, and time to first token.
