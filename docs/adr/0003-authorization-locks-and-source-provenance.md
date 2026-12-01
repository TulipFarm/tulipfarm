# Authorization locks, source provenance, and view-write boundaries

## Workspace authorization locks

Membership, role, and permission changes serialize against access checks through
workspace authorization locks. Reads take shared locks and writes take exclusive
locks. Because Postgres can allow incoming shared row locks to bypass a queued
exclusive lock, advisory-lock queuing is used so sustained reads cannot starve
writes. Lock acquisition and retry ordering are fixed across authorization,
workspace migrations, and memory search to avoid deadlocks and aborted
transactions. Reading membership inside a transaction invalidates cached
assumptions before granting access.

## Source authorization closure and provenance

Skills, grants, and citation IDs do not create read authority. Acting on or
sharing an artifact requires verifying every concrete source it depends on; an
unreadable or unverifiable source is never treated as safe. Personal memory and
Google integrations remain bound to their owner, and source eligibility never
replaces authorization for the containing chat or project. Data derived from
MCP tools cannot be forwarded to another tool or external service. Retained
artifacts preserve access checks to their underlying sources, and remote
provider checks are revalidated without holding database locks across network
calls.

## View-write disclosure and feature flags

Writes through a table view normalize constraint, stale-ID, and hidden-field
failures to `AccessDenied` so callers cannot infer out-of-view rows or fields;
predicate parameters may only narrow rows and never widen them. Feature flags
may restrict an already authorized action, never confer membership, roles, or
data access.
