FROM rust:1.99.1-bookworm AS gateway
RUN apt-get update && apt-get install -y --no-install-recommends pkg-config libzmq3-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /build
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY gateway gateway
COPY fixtures fixtures
RUN cargo build --locked --release -p splitfill-gateway

FROM node:22-bookworm-slim AS ens
WORKDIR /build/ens
RUN corepack enable
COPY ens/package.json ens/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod --ignore-scripts
COPY ens/src src

FROM python:3.11-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates caddy gosu libzmq5 tini util-linux \
    && rm -rf /var/lib/apt/lists/* \
    && pip install --no-cache-dir uv==0.9.30 \
    && useradd --system --no-create-home splitfill
WORKDIR /app
COPY sdk/python sdk/python
RUN uv sync --project sdk/python --locked --no-dev --no-editable
COPY --from=gateway /build/target/release/splitfill-gateway /usr/local/bin/splitfill-gateway
# The ENS verifier runs on loopback. It reads Sepolia and never holds a key.
COPY --from=ens /usr/local/bin/node /usr/local/bin/node
COPY --from=ens /build/ens ens
COPY serving/facilitated_settlement.py serving/local_facilitator.py serving/market_alert.py serving/market_snapshot.py serving/
COPY agents/splitfill_mcp.py agents/
# The simulator runs only when no real engine is attached (VLLM_URL unset).
COPY serving/mock-vllm/pyproject.toml serving/mock-vllm/uv.lock serving/mock-vllm/mock_vllm.py serving/mock-vllm/
RUN uv sync --project serving/mock-vllm --locked --no-dev
COPY deploy/fly/Caddyfile deploy/fly/start.sh deploy/fly/
EXPOSE 8080
ENTRYPOINT ["tini", "--", "bash", "/app/deploy/fly/start.sh"]
