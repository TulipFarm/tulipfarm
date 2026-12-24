FROM rust:1.100.1-slim-trixie AS chef
RUN apt-get update && apt-get install -y --no-install-recommends protobuf-compiler libprotobuf-dev
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    cargo install --locked cargo-chef --version 0.1.79
WORKDIR /repo

FROM chef AS rust-source
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY crates/ crates/
COPY apps/api-rs/ apps/api-rs/
COPY apps/cli/ apps/cli/
COPY apps/database-rs/ apps/database-rs/
COPY apps/gateway-rs/ apps/gateway-rs/
COPY apps/storage-worker-rs/ apps/storage-worker-rs/
COPY packages/workspace-storage/common/ packages/workspace-storage/common/

RUN cargo chef prepare --recipe-path /recipe.json

FROM chef AS rust-build
COPY --from=rust-source /recipe.json /recipe.json
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    --mount=type=cache,target=/repo/target,sharing=locked \
    cargo chef cook --release --locked --recipe-path /recipe.json -p tulipfarm-github-verifier -p tulipfarm-api
COPY --from=rust-source /repo/ ./
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    --mount=type=cache,target=/repo/target,sharing=locked \
    cargo build --release --locked -p tulipfarm-github-verifier --bin tulipfarm-history-worker -p tulipfarm-api --bin tulipfarm-api \
    && cp target/release/tulipfarm-history-worker target/release/tulipfarm-api /usr/local/bin/

FROM debian:trixie-slim AS history-worker
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -o 1000 -g 1000 -m 0700 /run/tulipfarm-history
COPY --from=rust-build /usr/local/bin/tulipfarm-history-worker /usr/local/bin/tulipfarm-history-worker
ENV NODE_ENV=production GITHUB_VERIFIER_SOCKET=/run/tulipfarm-history/verifier.sock
USER 1000:1000
ENTRYPOINT ["/usr/local/bin/tulipfarm-history-worker"]

FROM node:26-slim AS build
RUN npm install --global pnpm@11.5.3
WORKDIR /repo
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY patches/ patches/
# Filtered installs may not include every patched package; the full install stays strict.
RUN printf '\nallowUnusedPatches: true\n' >> pnpm-workspace.yaml
RUN pnpm fetch
COPY packages/ packages/
COPY apps/api/ apps/api/
COPY apps/gateway/ apps/gateway/
# Legacy deploy checks the whole lockfile, where xlsx is a URL tarball pinned by integrity.
RUN pnpm install --offline --frozen-lockfile --filter @tulipfarm/api... \
    && pnpm --filter @tulipfarm/api... build \
    && pnpm --filter @tulipfarm/api deploy --legacy --prod --config.block-exotic-subdeps=false /out
FROM build AS local-identity
RUN node packages/build-info/generate.ts api /out/version.json --local

FROM build AS release-identity
ARG RELEASE_VERSION
ARG RELEASE_COMMIT
RUN RELEASE_VERSION=$RELEASE_VERSION RELEASE_COMMIT=$RELEASE_COMMIT node packages/build-info/generate.ts api /out/version.json

FROM node:26-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
ENV HOST=0.0.0.0 PORT=3001
ENV TULIPFARM_API_BINARY=/usr/local/bin/tulipfarm-api TULIPFARM_API_VERSION_FILE=/app/version.json
COPY --from=rust-build /usr/local/bin/tulipfarm-api /usr/local/bin/tulipfarm-api
WORKDIR /app
COPY --from=build --chown=node:node /out/package.json ./
COPY --from=build --chown=node:node /out/node_modules node_modules
COPY --from=build --chown=node:node /repo/apps/api/dist dist
USER node
EXPOSE 3001
CMD ["node", "dist/server.js"]

FROM runtime AS local
ENV NODE_ENV=development
COPY --from=local-identity --chown=node:node /out/version.json ./

FROM runtime AS production
ENV NODE_ENV=production
COPY --from=release-identity --chown=node:node /out/version.json ./
