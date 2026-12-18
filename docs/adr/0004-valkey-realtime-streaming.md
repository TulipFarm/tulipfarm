# ADR 0004: Valkey for Real-Time Conversation Streaming and Event Fanout

## Status

Accepted

## Context

Live conversation streaming previously wrote partial reply text to Postgres (`UPDATE tf_conversation_turns SET streamed = ...`) every 100–200ms and broadcast real-time events via Postgres `pg_notify` + `LISTEN` across two channels (`tf_conversation_events` and `tulipfarm_recommendations_v1`).

Under concurrent chats, this architecture caused severe primary Postgres write amplification (20–190 transactions per turn), lock contention, and dedicated `LISTEN` connections on both `apps/api` and `apps/worker`. It also could not cleanly support multi-device reconnect replay or future multi-user shared chats and live brainstorming without multiplying Postgres load.

## Decision

Move all ephemeral real-time streaming state and pub/sub fanout off Postgres onto **Valkey** (`valkey/valkey:8.1-alpine`, BSD-3-Clause), configured via `VALKEY_URL` and required across local dev (`compose.yaml`), self-host (`self-host/compose.yaml`), and hosted deployments:

1. **Postgres stores durable state only:** conversation turns, messages, tool execution steps, recommendations, and permissions are written to Postgres only at durable boundaries (turn creation, first-text timing mark once per turn, step completion, turn settlement/stop).
2. **Valkey carries all ephemeral live state and fanout:**
   - Pub/Sub channels `tf_conversation_events` and `tulipfarm_recommendations_v1` replace Postgres `pg_notify` / `LISTEN` completely.
   - Live partial reply buffers live in Valkey keys `tf:turn-stream:<workspaceId>:<conversationId>:<turnId>` (10-minute TTL) instead of periodic Postgres `UPDATE ... SET streamed` writes. Both `canReadStream` and `keepStoppedReply` read from Valkey first and fall back to Postgres `streamed` for rolling-deploy safety.
   - Bounded Valkey Streams (`tf:conv-stream:<workspaceId>:<conversationId>`, `MAXLEN ~ 200`, 10-minute TTL) enable reconnect replay for multi-device and future multi-user sessions.
3. **Post-commit transactional visibility:** every event tied to a Postgres write publishes via `afterCommit(tx.client, ...)` so subscribers never observe uncommitted state.
4. **Graceful degradation:** Valkey is ephemeral (no AOF/RDB persistence). If Valkey disconnects, turns still complete and persist to Postgres, the API event hub marks itself unhealthy (`503` on SSE) and broadcasts `resync` upon reconnection.
5. **Collaboration-ready envelope:** `conversationNotificationSchema` includes `presence` and `access-revoked` kinds so direct chat sharing and live brainstorming can reuse the same transport and per-viewer server-side access enforcement.

## Consequences

- **Positive:** eliminates 100–200ms streaming Postgres writes and removes all Postgres `LISTEN` connections (including `pools.subagentStops`), freeing primary Postgres CPU and connections for durable reads/writes.
- **Positive:** gives every deployment (local, self-host, cloud) a shared low-memory (~32–64 MiB) Valkey instance ready for future rate limiting, auth caching, and multi-user collaboration.
- **Trade-off:** adds one lightweight required infrastructure container (`valkey`) to Compose and hosted environments.
