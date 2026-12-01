# ADR-0009: Rust Storage, Crypto, and Cross-Language Parity Invariants

## Status

Accepted

## Context

The Rust backend services and shared crates operate alongside TypeScript packages against shared Postgres databases, S3-compatible object storage, Temporal task queues, and encrypted envelopes. Several serialization, locking, and connection invariants must remain byte-for-byte or behaviorally identical across both runtimes.

## Decisions

### Cross-Language Crypto and Canonical Serialization

1. **Keyring AAD format:** Additional authenticated data in `crates/tulipfarm-keyring/src/lib.rs` must serialize exactly as `[1, workspaceId, capability, generation, keyId]`; altering this representation breaks ciphertext compatibility and tenant/capability binding.
2. **Email delivery envelope:** Rust and TypeScript workers share an AES-256-GCM envelope whose AAD binds ciphertext to delivery ID and key ID, preventing cross-row substitution (`apps/worker-rs/src/activities/email_delivery.rs`).
3. **Canonical JSON and action-review parity:** Canonical JSON in `crates/tulipfarm-tables/src/canonical.rs` sorts keys by UTF-16 code units and matches JavaScript number serialization to preserve cross-language digests. Action-review policy serialization preserves JavaScript JSON key ordering, and the compiler uses a closed grammar that requests clarification rather than guessing on ambiguous or overlapping exclusions (`apps/api-rs/src/workspace_settings.rs`).

### Database, TLS, and Locking

4. **Strict TLS and lazy pools:** PostgreSQL `verify-ca` and `verify-full` map to `require` in `crates/tulipfarm-db/src/pool.rs` because the Rust TLS connector always verifies both certificate chain and hostname; compatibility mapping must never weaken verification. Pool creation is lazy and must not open sockets until first use (matching Node `pg.Pool`), and `apps/gateway/src/main.rs` defers database connectivity errors until request time so an unreachable database does not block startup.
5. **Lock ordering and serialization:**
   - Authorization locking in `crates/tulipfarm-access/src/lock.rs` combines an advisory queue with a row lock and retries lock-unavailable/deadlock errors inside a savepoint.
   - Catalog locks acquire in deterministic UUID order to avoid lock-order deadlocks (`apps/api-rs/src/tables_store.rs`).
   - Per-table/request advisory locks serialize duplicate table mutations (`apps/api-rs/src/tables_mutations.rs`).
   - Proposal execution serializes concurrent workers on the same proposal and retains TypeScript parity lock, statement, and transaction timeouts (`crates/tulipfarm-tables/src/execution.rs`).
6. **Schema compatibility and naming:** Action-review policy reads use `FOR SHARE` and fall back to the legacy default for workspaces below migration version 113 (`crates/tulipfarm-workspace-storage/src/action_review.rs`). Built-in workspace-member field columns use `f_` followed by the hyphen-stripped field UUID (`apps/api-rs/src/actors.rs`). Unencodable provider slugs are skipped for the client schema (`apps/api-rs/src/auth_and_ops.rs`).

### Object Storage, Streaming, and Temporal

7. **Idempotent object creation:** Conditional object writes use `If-None-Match: *`, treating HTTP 412 as success so retries remain idempotent (`crates/tulipfarm-object-storage/src/lib.rs`).
8. **Postgres event streaming:** Event streaming uses a dedicated Postgres listener with a startup notification probe; reconnects trigger client resync, and preview buffers are bounded and expire (`apps/api-rs/src/events.rs`).
9. **Temporal workflow and queue isolation:** Workspace provisioning uses a stable workflow ID, explicit conflict/reuse policies, and a bounded start deadline (`apps/api-rs/src/temporal.rs`). Staged Rust workers poll an isolated task queue so they do not pick up workflows registered only by TypeScript workers (`apps/worker-rs/src/config.rs`).

## Consequences

- Rust and TypeScript services can safely read and write shared encrypted rows, canonical digests, and workspace schemas during and after the migration.
- Changes to AAD formats, canonical JSON ordering, TLS verification, or lock ordering require updating this ADR and verifying cross-runtime tests.
