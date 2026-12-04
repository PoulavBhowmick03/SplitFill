#!/usr/bin/env bash
set -euo pipefail
umask 077

: "${SPLITFILL_OPERATOR_KEYSTORE_BASE64:?required}"
: "${SPLITFILL_OPERATOR_PASSWORD:?required}"
: "${SPLITFILL_MARKET_ADMIN_TOKEN:?required}"
: "${SPLITFILL_SALT_SECRET:?required}"
: "${SPLITFILL_PUBLIC_URL:?required}"
: "${VLLM_URL:?required}"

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

children=()
cleanup() {
  if (("${#children[@]}")); then kill "${children[@]}" 2>/dev/null || true; fi
  wait || true
}
trap cleanup EXIT
trap 'exit 0' TERM INT

gosu splitfill sdk/python/.venv/bin/python -m serving.facilitated_settlement --port 18102 &
children+=("$!")
gosu splitfill splitfill-gateway &
children+=("$!")
gosu splitfill caddy run --config deploy/fly/Caddyfile --adapter caddyfile &
children+=("$!")
wait -n "${children[@]}"
