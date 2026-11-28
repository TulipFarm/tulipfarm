FROM public.ecr.aws/docker/library/rust:1.100-slim-bookworm AS build
WORKDIR /repo
COPY Cargo.toml Cargo.lock ./
COPY crates/ crates/
COPY apps/ apps/
RUN cargo build --release --locked --bin tulipfarm-snippet-broker

FROM node:26-slim AS identity-base
RUN npm install --global pnpm@11.5.3
WORKDIR /repo
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY patches/ patches/
COPY packages/build-info/ packages/build-info/
RUN printf '\nallowUnusedPatches: true\n' >> pnpm-workspace.yaml
RUN pnpm install --frozen-lockfile --filter @tulipfarm/build-info...

FROM identity-base AS local-identity
RUN mkdir -p /out && node packages/build-info/generate.mjs snippet-broker /out/version.json --local

FROM identity-base AS release-identity
ARG RELEASE_VERSION
ARG RELEASE_COMMIT
RUN mkdir -p /out && RELEASE_VERSION=$RELEASE_VERSION RELEASE_COMMIT=$RELEASE_COMMIT node packages/build-info/generate.mjs snippet-broker /out/version.json

FROM debian:bookworm-slim AS runtime
RUN apt-get update && apt-get install --no-install-recommends -y docker-cli ca-certificates && rm -rf /var/lib/apt/lists/*
ENV HOST=0.0.0.0 PORT=8090
WORKDIR /app
COPY --from=build /repo/target/release/tulipfarm-snippet-broker /usr/local/bin/tulipfarm-snippet-broker
CMD ["tulipfarm-snippet-broker"]

FROM runtime AS local
ENV NODE_ENV=development
COPY --from=local-identity /out/version.json ./

FROM runtime AS production
ENV NODE_ENV=production
COPY --from=release-identity /out/version.json ./
