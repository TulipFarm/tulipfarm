FROM rust:1.95-slim-trixie AS builder
RUN apt-get update \
    && apt-get install -y --no-install-recommends protobuf-compiler libprotobuf-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /repo
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY crates/ crates/
COPY apps/api-rs/ apps/api-rs/
COPY apps/cli/ apps/cli/
COPY apps/database-rs/ apps/database-rs/
COPY apps/gateway-rs/ apps/gateway-rs/
COPY apps/storage-worker-rs/ apps/storage-worker-rs/
COPY packages/workspace-storage/common/ packages/workspace-storage/common/
COPY packages/workspaces/data/ packages/workspaces/data/
RUN cargo build --release --locked -p tulipfarm-storage-worker --bin tulipfarm-storage-worker

FROM node:26-slim AS release-identity
ARG RELEASE_VERSION
ARG RELEASE_COMMIT
RUN npm install --global pnpm@11.5.3
WORKDIR /repo
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY patches/ patches/
RUN printf '\nallowUnusedPatches: true\n' >> pnpm-workspace.yaml
COPY packages/build-info/ packages/build-info/
RUN pnpm install --frozen-lockfile --filter @tulipfarm/build-info \
    && RELEASE_VERSION=$RELEASE_VERSION RELEASE_COMMIT=$RELEASE_COMMIT node packages/build-info/generate.ts storage-maintenance /tmp/version.json

FROM debian:trixie-slim AS storage-maintenance
RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 1000 app \
    && useradd --system --uid 1000 --gid 1000 --create-home app
WORKDIR /app
COPY --from=builder /repo/target/release/tulipfarm-storage-worker /usr/local/bin/tulipfarm-storage-worker
COPY --from=release-identity --chown=app:app /tmp/version.json /app/version.json
USER app
CMD ["/usr/local/bin/tulipfarm-storage-worker"]
