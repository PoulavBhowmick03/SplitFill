set shell := ["bash", "-eu", "-o", "pipefail", "-c"]

# Ethereum Sepolia, where splitfill.eth lives. Override by exporting your own URL.
export SPLITFILL_ENS_RPC_URL := env_var_or_default("SPLITFILL_ENS_RPC_URL", "https://ethereum-sepolia-rpc.publicnode.com")

default:
    @just --list

setup:
    cd contracts && npm ci --ignore-scripts
    cd serving/mock-vllm && uv sync --locked
    cd sdk/python && uv sync --locked
    cd auditor && uv sync --locked
    cd ens && pnpm install --frozen-lockfile

build:
    cargo build --workspace --locked

check: setup build
    cargo fmt --all --check
    cargo clippy --workspace --all-targets --locked -- -D warnings
    cargo test --workspace --locked
    cd contracts && forge fmt --check && forge test
    serving/mock-vllm/.venv/bin/ruff format --check --config 'extend-exclude = ["bench/artifacts"]' agents auditor bench serving sdk/python
    serving/mock-vllm/.venv/bin/ruff check --config 'extend-exclude = ["bench/artifacts"]' agents auditor bench serving sdk/python
    cd serving/mock-vllm && uv run --locked pytest
    cd sdk/python && uv run --locked pytest
    cd auditor && uv run --locked pytest
    cd ens && pnpm lint && pnpm test
    uv run --project sdk/python --locked python bench/local_demo.py --lost-response --sdk
    uv run --project sdk/python --locked python bench/facilitated_demo.py
    uv run --project sdk/python --locked python bench/facilitated_demo.py --async-read
    uv run --project sdk/python --locked python bench/market_demo.py --output bench/artifacts/market-anvil.json
    uv run --project sdk/python --locked python bench/publish_demo.py --output bench/artifacts/publish-anvil.json
    uv run --project agents --locked python -m agents.demo --output bench/artifacts/agent-check.json
    cd dashboard && pnpm install --frozen-lockfile && pnpm lint && pnpm test && pnpm build

demo: setup build
    uv run --no-project python bench/local_demo.py

demo-agents: setup build
    uv run --project agents --locked python -m agents.demo --output dashboard/public/demo.json

dashboard:
    cd dashboard && pnpm install --frozen-lockfile && pnpm dev --hostname 127.0.0.1

e2e-local: setup build
    uv run --project sdk/python --locked python bench/local_demo.py --lost-response --sdk

mock-up:
    cd serving/mock-vllm && uv run --locked python -m mock_vllm

gpu-serve profile="smoke":
    bash serving/vllm-gpu.sh "{{profile}}"

gpu-smoke:
    uv run --project serving/mock-vllm --locked python bench/vllm_smoke.py --output bench/artifacts/vllm-smoke.json

gpu-ttft url="http://127.0.0.1:8001":
    uv run --project serving/mock-vllm --locked python bench/ttft.py --url "{{url}}" --output bench/artifacts/vllm-ttft.json

bench-pooled-cost: setup build
    uv run --project serving/mock-vllm --locked python bench/pooled_cost.py --output bench/artifacts/pooled-cost.json

gpu-accounting url="http://127.0.0.1:8001" events="tcp://127.0.0.1:5557": setup build
    uv run --project serving/mock-vllm --locked python bench/vllm_accounting.py --url "{{url}}" --events "{{events}}" --output bench/artifacts/vllm-accounting.json

e2e-facilitated: setup build
    uv run --project sdk/python --locked python bench/facilitated_demo.py

market-smoke: setup build
    uv run --project sdk/python --locked python bench/market_demo.py --output bench/artifacts/market-anvil.json

market-metal url events: setup build
    uv run --project sdk/python --locked python bench/market_demo.py --url "{{url}}" --events "{{events}}" --output bench/artifacts/market-metal.json

market-eviction url events: setup build
    uv run --project sdk/python --locked python bench/market_demo.py --force-eviction --url "{{url}}" --events "{{events}}" --output bench/artifacts/market-metal-eviction.json

gpu-rent-smoke url="http://127.0.0.1:8001" events="tcp://127.0.0.1:5557": setup build
    uv run --project serving/mock-vllm --locked python bench/rent_demo.py --url "{{url}}" --events "{{events}}" --output bench/artifacts/vllm-rent.json

market-local url="" model="splitfill-a": setup build
    cd dashboard && pnpm install --frozen-lockfile && pnpm build
    uv run --project sdk/python --locked python bench/local_market.py --state "bench/artifacts/local-market-$(date +%s)" --model "{{model}}" {{ if url == "" { "" } else { "--url " + quote(url) } }}

# Manual: writes one ENSIP-24 record on Sepolia. Needs SPLITFILL_SMOKE_KEY, SPLITFILL_SMOKE_NAME, SPLITFILL_ENS_RPC_URL.
ens-smoke:
    cd ens && pnpm smoke

# Simulate (default) or send (add --send) provision.ts calldata on Sepolia. Example: just ens-apply calls.json
ens-apply file *flags:
    cd ens && pnpm apply {{file}} {{flags}}

# Rehearse the whole ENS flow on a local fork of Sepolia. No key, no real transaction.
# Needs SPLITFILL_ENS_OWNER (the address that owns the name) and a Sepolia RPC.
ens-rehearse rpc="https://ethereum-sepolia-rpc.publicnode.com":
    #!/usr/bin/env bash
    set -euo pipefail
    : "${SPLITFILL_ENS_OWNER:?set SPLITFILL_ENS_OWNER to the address that owns the name}"
    anvil --fork-url "{{rpc}}" --port 8546 --silent &
    fork=$!
    trap 'kill $fork 2>/dev/null || true' EXIT
    for _ in $(seq 1 30); do
        curl -s -o /dev/null -X POST -H 'content-type: application/json' \
            --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' \
            http://127.0.0.1:8546 && break
        sleep 1
    done
    cd ens && pnpm provision http://127.0.0.1:8546

# Self-service claims on a Sepolia fork: grant, deploy the fleet resolver, claim, verify.
ens-claim-rehearse rpc="https://ethereum-sepolia-rpc.publicnode.com":
    #!/usr/bin/env bash
    set -euo pipefail
    : "${SPLITFILL_ENS_OWNER:?set SPLITFILL_ENS_OWNER to the address that owns the name}"
    anvil --fork-url "{{rpc}}" --port 8547 --silent &
    fork=$!
    trap 'kill $fork 2>/dev/null || true' EXIT
    for _ in $(seq 1 30); do
        curl -s -o /dev/null -X POST -H 'content-type: application/json' \
            --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' \
            http://127.0.0.1:8547 && break
        sleep 1
    done
    cd ens && node --experimental-strip-types src/claim-rehearse.ts http://127.0.0.1:8547

# REAL Sepolia transactions: the same flow as ens-rehearse, sent with a testnet key.
# Needs SPLITFILL_SMOKE_KEY, SPLITFILL_GATEWAY_URL, SPLITFILL_PAY_TO, SPLITFILL_GATEWAY_WALLET.
# Run `just ens-rehearse` first.
ens-provision rpc:
    cd ens && pnpm provision {{rpc}} --live

# ENS-mode end to end on the local stack, with a local fork of Sepolia. Nothing is sent to Sepolia.
# Needs SPLITFILL_ENS_OWNER (the address that owns the name).
e2e-ens: setup build
    cd ens && pnpm install --frozen-lockfile
    uv run --project sdk/python --locked python bench/ens_demo.py

# Read-only check of the live ENS state on Sepolia. No key, sends nothing.
ens-check name="splitfill.eth":
    cd ens && pnpm check {{name}}

# Run the inference engine on Modal. Needs `uvx modal setup` and the splitfill-vllm secret first.
modal-deploy:
    uvx modal deploy serving/modal_vllm.py

# Wake the GPU and wait until it answers, before a demo or a recording. Needs VLLM_URL and
# VLLM_API_KEY in the environment. A cold start takes about 4 minutes.
modal-warm:
    #!/usr/bin/env bash
    set -euo pipefail
    : "${VLLM_URL:?set VLLM_URL}" "${VLLM_API_KEY:?set VLLM_API_KEY}"
    for i in $(seq 1 60); do
        code=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $VLLM_API_KEY" "$VLLM_URL/v1/models" || true)
        [ "$code" = "200" ] && { echo "engine ready after about $((i * 10))s"; exit 0; }
        sleep 10
    done
    echo "engine did not answer in 10 minutes" >&2; exit 1

# Stop the always-warm GPU when the demo is over.
modal-stop:
    uvx modal app stop splitfill-vllm

# Point the gateway's ENS endpoint record at a new URL. Changes only that record.
# Dry run by default. Add --send to send it (needs SPLITFILL_SMOKE_KEY and SPLITFILL_ENS_RPC_URL).
# Owner step for self-service claims: let the registrar register names. Prints calldata.
ens-grant-registrar registrar *flags:
    cd ens && node --experimental-strip-types src/claims-cli.ts grant {{registrar}} > /tmp/splitfill-grant.json
    cd ens && pnpm apply /tmp/splitfill-grant.json {{flags}}

ens-set-mcp url *flags:
    cd ens && node --experimental-strip-types src/set-mcp.ts splitfill.eth {{url}} > /tmp/splitfill-mcp.json
    cd ens && pnpm apply /tmp/splitfill-mcp.json {{flags}}

ens-set-endpoint url *flags:
    cd ens && node --experimental-strip-types src/set-endpoint.ts splitfill.eth {{url}} > /tmp/splitfill-endpoint.json
    cd ens && pnpm apply /tmp/splitfill-endpoint.json {{flags}}

# Check the live demo before recording or judging. Reads public state only. Exit 1 on a failure.
# Set VLLM_URL and VLLM_API_KEY (from .env) to also check that the GPU is awake.
preflight:
    python3 bench/preflight.py
