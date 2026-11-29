# syntax=docker/dockerfile:1.7

FROM public.ecr.aws/docker/library/rust:1.100-slim-bookworm AS builder
RUN apt-get update && apt-get install -y --no-install-recommends protobuf-compiler libprotobuf-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /repo
COPY Cargo.toml Cargo.lock ./
COPY crates/ crates/
COPY apps/ apps/
COPY packages/config/catalog/models.json packages/config/catalog/models.json
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    --mount=type=cache,target=/repo/target \
    cargo build --release --locked --bin tulipfarm-api \
    && cp /repo/target/release/tulipfarm-api /usr/local/bin/tulipfarm-api

FROM debian:bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --no-create-home tulipfarm
ENV HOST=0.0.0.0 PORT=3001
WORKDIR /app
COPY --from=builder --chown=tulipfarm:tulipfarm /usr/local/bin/tulipfarm-api /app/tulipfarm-api
USER tulipfarm
EXPOSE 3001
CMD ["/app/tulipfarm-api"]

FROM runtime AS local
ENV NODE_ENV=development
USER root
RUN printf '{"version":"development","commit":"development"}\n' > /app/version.json \
    && chown tulipfarm:tulipfarm /app/version.json
USER tulipfarm

FROM runtime AS production
ENV NODE_ENV=production
ARG RELEASE_VERSION=development
ARG RELEASE_COMMIT=development
USER root
RUN printf '{"version":"%s","commit":"%s"}\n' "$RELEASE_VERSION" "$RELEASE_COMMIT" > /app/version.json \
    && chown tulipfarm:tulipfarm /app/version.json
USER tulipfarm
