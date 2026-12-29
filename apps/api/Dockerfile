FROM rust:1.95-slim-trixie AS api-front
RUN apt-get update && apt-get install -y --no-install-recommends protobuf-compiler libprotobuf-dev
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
RUN cargo build --release --locked -p tulipfarm-api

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
COPY --from=api-front /repo/target/release/tulipfarm-api /usr/local/bin/tulipfarm-api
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
