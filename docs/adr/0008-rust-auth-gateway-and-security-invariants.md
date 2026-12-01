# ADR-0008: Rust Auth, Gateway, and Security Invariants

## Status

Accepted

## Context

The Rust HTTP API (`apps/api-rs`), gateway (`apps/gateway`), unified worker (`apps/worker-rs`), and shared auth/access crates (`crates/tulipfarm-auth`, `crates/tulipfarm-access`) maintain wire-level compatibility with Better Auth and enforce strict security boundaries across multi-tenant workspaces, preview hosts, secrets, and streaming endpoints.

## Decisions

### Authentication and Token Security

1. **Better Auth compatibility:** Password hashing uses Better Auth's scrypt parameters with NFKC password normalization (`apps/api-rs/src/better_auth.rs`). Signed session cookies use standard Base64 HMAC-SHA256 verified in constant time (`crates/tulipfarm-auth/src/session.rs`). Password resets must revoke existing sessions. Google OAuth linking may fall back to matching an existing user by email, treating Google as a trusted email provider.
2. **Personal access tokens:** Newly issued PATs are returned to the caller only once; only a SHA-256 digest of the complete presented token is persisted (`crates/tulipfarm-auth/src/access_token.rs`).
3. **Browser CSRF origin checks:** Mutating browser requests must validate the `Origin` header, while requests without an `Origin` header remain permitted for non-browser API clients (`apps/api-rs/src/auth.rs`, `apps/api-rs/src/security.rs`).

### Secret and Credential Isolation

4. **Secret route hardening:** Secret endpoints enforce `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, same-origin checks on mutations, and uniform validation errors so responses never leak secret values. Secret digests must never include the secret value itself (`apps/api-rs/src/secrets.rs`).
5. **Role and worker isolation:** The email-delivery database role must not have read access to user or authentication tables (`apps/worker-rs/src/activities/email_delivery.rs`). Ordinary workers must never receive storage-maintenance credentials; configuration loading enforces this boundary (`apps/worker-rs/src/config.rs`).

### Gateway and Preview Boundaries

6. **OSS hosting trait boundary:** `apps/gateway` keeps hosting behind an OSS `AppHost` trait so private Spawnbox integration can be injected without adding a Node runtime dependency (`apps/gateway/src/app_host.rs`).
7. **Header filtering and trusted proxies:** The gateway forwards only filtered client headers, strips forged and internal `TulipFarm-*` headers before adding trusted proxy metadata and endpoint credentials, and derives client address, protocol, and routed host only through configured trusted proxy hops (`apps/gateway/src/forward.rs`, `apps/gateway/src/http.rs`). Public app-data view routes rely on the gateway-signed `TulipFarm-Request` header (`apps/api-rs/src/apps_and_pages.rs`).
8. **Preview host isolation:** Preview hosts block Service Worker registration and require CSRF-origin validation on unsafe requests plus a preview cookie for draft access (`apps/gateway/src/preview.rs`).

### Post-Read Re-Authorization, Redaction, and Governance

9. **Re-authorization after I/O:** File downloads re-authorize after reading because access may be revoked mid-transfer; file uploads check idempotent replay and quota before writing to S3 (`apps/api-rs/src/files.rs`). Knowledge search authorizes document IDs before querying Keep and re-authorizes during chunk hydration (`apps/api-rs/src/knowledge.rs`).
10. **Stream redaction:** Event streams must redact internal tool and reasoning details for restricted viewers (`apps/api-rs/src/events.rs`).
11. **Invitation and sharing semantics:** Invitation deduplication canonicalizes Gmail dot/plus aliases and `googlemail.com` while preserving the typed address for delivery. Invitation tokens require a lowercase-hex UUID plus a 43-character base64url secret (`apps/api-rs/src/governance_email.rs`). Redeeming an already-consumed invitation is idempotent for the active member, but a user removed after invitation creation cannot redeem it (`apps/api-rs/src/governance_invitations.rs`). Team asset sharing requires a team manager except for `_everyone` and `_admin` (`crates/tulipfarm-access/src/members.rs`).
12. **Process-startup and SQL-fragment safety:** Any process environment mutation in `apps/api-rs/src/main.rs` must execute strictly before Tokio worker threads start. SQL predicate expressions passed into `crates/tulipfarm-access/src/grants.rs` must be trusted internal fragments or parameter placeholders, never untrusted input.

## Consequences

- Security and wire-format invariants remain auditable across Rust and TypeScript implementations without relying on inline code comments.
- Any change to cookie signing, header filtering, re-authorization ordering, or worker credential boundaries requires updating this ADR.
