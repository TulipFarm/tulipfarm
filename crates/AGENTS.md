# Rust Workspace (`crates/` & Rust `apps/`) — Agent Guide

Applies to `Cargo.toml`, `crates/tulipfarm-*`, `apps/api-rs`, `apps/worker-rs`,
`apps/storage-worker`, and `apps/gateway`.

## Topology & Workspace Rules

- **Single Cargo workspace** at repo root (`Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`,
  edition `2024`).
- **Keep `apps/*` thin:** domain logic, crypto, DB pools/queries, Temporal wiring, and protocol
  clients belong in `crates/tulipfarm-*`, never duplicated per binary.
- **Keep `apps/storage-worker` isolated:** it holds privileged DDL/migration credentials and must
  never be merged with workers that hold LLM keys, OAuth tokens, or user-file bucket access.
- **Centralize dependency versions** in root `[workspace.dependencies]` and inherit via
  `workspace = true`. Never pull conflicting major versions of `tokio`, `hyper`, `serde`, or
  `tokio-postgres`.
- **Keep crate boundaries acyclic and narrow** so incremental builds stay fast.

## Standard Stack

| Concern             | Default crate(s)                                               | Notes                                                                     |
| ------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Async runtime       | `tokio`                                                        | `default-features = false`; never `features = ["full"]` in library crates |
| HTTP server / proxy | `axum`, `tower`, `http`                                        | Stream bodies; avoid buffering full responses                             |
| HTTP client         | `reqwest` (`rustls-tls`)                                       | Pure-Rust TLS only (no OpenSSL system dep)                                |
| Postgres            | `tokio-postgres`, `deadpool-postgres`, `tokio-postgres-rustls` | Raw SQL; existing SQL migrations are the single source of truth           |
| Temporal            | `temporalio-sdk`, `temporalio-client`                          | Match existing workflow/activity names and JSON payloads                  |
| Crypto              | `aes-gcm`, `sha2`, `hmac`, `scrypt`, `rand`                    | Maintain byte-for-byte interop with existing Node/Better Auth formats     |
| Serialization       | `serde`, `serde_json`                                          | Preserve exact JSON wire contracts with `apps/web`                        |
| Errors              | `thiserror` (crates), `anyhow` (binaries)                      | Structured typed errors in `crates/`                                      |
| Observability       | `tracing`, `tracing-subscriber`, `tulipfarm-telemetry`         | Structured logs and OTLP telemetry; never log secrets or message text     |

Check `cargo tree` before adding a dependency; prefer a small function over a heavy transitive tree.

## Simplicity, Safety & Performance

- **No panics in production code:** do not use `.unwrap()`, `.expect()`, `panic!()`, `todo!()`, or
  `unimplemented!()` outside tests. Return typed `Result`s.
- **No `unsafe` by default:** prefer `#![forbid(unsafe_code)]` unless explicitly justified.
- **Allocation-light hot paths:** borrow (`&str`, `&[u8]`) over cloning; use `Bytes` / `Arc<str>`
  for shared immutable data; bound caches, queues, and channels; avoid `O(N)` scans under locks.
- **Avoid over-abstraction:** no single-implementation traits or deep generic layers unless needed
  for a real polymorphism or test boundary.
- **Feature flags:** gate product features through `tulipfarm-config` feature flags, never raw env
  vars.
- **No comments:** `tooling/check-rust-comments.ts` bans all Rust comments (`//`, `///`, `//!`,
  `/* */`). Record non-obvious architectural or parity decisions in `docs/adr/`.
- **Build speed matters:** keep `default-features = false`, avoid heavy proc-macros, and protect
  Docker `cargo-chef` caching.

## Verification

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

For service changes, verify against real local Postgres/Temporal (`pnpm infra:up && pnpm dev:setup`)
and check HTTP status codes, cookies, JSON shapes, SQL casts, and telemetry parity.
