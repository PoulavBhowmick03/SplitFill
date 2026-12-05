#!/usr/bin/env bash
set -euo pipefail
umask 077

: "${SPLITFILL_OPERATOR_KEYSTORE_BASE64:?required}"
: "${SPLITFILL_OPERATOR_PASSWORD:?required}"
: "${SPLITFILL_MARKET_ADMIN_TOKEN:?required}"
: "${SPLITFILL_SALT_SECRET:?required}"
: "${SPLITFILL_PUBLIC_URL:?required}"

if ! mountpoint -q /data; then
  echo "The persistent Fly volume must be mounted at /data" >&2
  exit 1
fi

install -d -m 700 -o splitfill -g "$(id -gn splitfill)" /run/splitfill /data/catalog
chown splitfill:"$(id -gn splitfill)" /data
printf '%s' "$SPLITFILL_OPERATOR_KEYSTORE_BASE64" | base64 -d > /run/splitfill/operator.json
printf '%s\n' "$SPLITFILL_OPERATOR_PASSWORD" > /run/splitfill/operator.password
chown splitfill:"$(id -gn splitfill)" /run/splitfill/operator.{json,password}
unset SPLITFILL_OPERATOR_KEYSTORE_BASE64 SPLITFILL_OPERATOR_PASSWORD
export SPLITFILL_OPERATOR_KEYSTORE=/run/splitfill/operator.json
export SPLITFILL_OPERATOR_PASSWORD_FILE=/run/splitfill/operator.password

# The registrar key reaches only the claim service, never the other children.
registrar_key="${SPLITFILL_REGISTRAR_KEY:-}"
unset SPLITFILL_REGISTRAR_KEY

children=()
cleanup() {
  if (("${#children[@]}")); then kill "${children[@]}" 2>/dev/null || true; fi
  wait || true
}
trap cleanup EXIT
trap 'exit 0' TERM INT

if [ -z "${VLLM_URL:-}" ]; then
  # No real engine attached. Run the simulator on loopback so the payment path is
  # real while the answers are simulated. Set VLLM_URL to switch to a real engine.
  echo "VLLM_URL is not set: starting the mock vLLM simulator" >&2
  (cd serving/mock-vllm && exec gosu splitfill .venv/bin/python -m mock_vllm --port 18103 --zmq tcp://127.0.0.1:5557) &
  children+=("$!")
  export VLLM_URL=http://127.0.0.1:18103
  for _ in $(seq 1 100); do
    (echo > /dev/tcp/127.0.0.1/18103) 2>/dev/null && break
    sleep 0.2
  done
fi

# ENS verifier: lets the gateway mark a payer's claimed name as verified.
(cd ens && exec gosu splitfill node --experimental-strip-types src/server.ts) &
children+=("$!")
for _ in $(seq 1 50); do
  (echo > /dev/tcp/127.0.0.1/18104) 2>/dev/null && break
  sleep 0.2
done

# Self-service claims run only when a registrar key and fleet resolver are configured.
if [ -n "$registrar_key" ] && [ -n "${SPLITFILL_CLAIM_RESOLVER:-}" ]; then
  (cd ens && exec env SPLITFILL_REGISTRAR_KEY="$registrar_key" gosu splitfill node --experimental-strip-types src/claim-server.ts) &
  children+=("$!")
fi
unset registrar_key

# Read-only MCP server (no buyer key is set here, so it has no buy tool).
gosu splitfill sdk/python/.venv/bin/python agents/splitfill_mcp.py --http 18105 &
children+=("$!")

gosu splitfill sdk/python/.venv/bin/python -m serving.facilitated_settlement --port 18102 &
children+=("$!")
gosu splitfill splitfill-gateway &
children+=("$!")
gosu splitfill caddy run --config deploy/fly/Caddyfile --adapter caddyfile &
children+=("$!")
wait -n "${children[@]}"
