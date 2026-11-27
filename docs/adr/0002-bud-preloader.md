# Bud preloads matched workspace items instead of listing the workspace

Bud used to put the whole workspace inventory and skills list in every
reminder, send 34 always-on tool schemas on every call, and rely on
`tools_search` for the rest. A "hi" cost about 114k input tokens. A request
such as "apply for one leave" also needed several discovery calls before the
first write.

We decided that a Preloader runs before a turn's first call. It matches the
user's message against workspace items (tables, skills, agents, workflows)
by embedding and keyword, and asks a small fast model only when the top
matches are close or nothing fits. It then adds only the matched schemas and
the tools that act on them. The reminder keeps only per-user and per-turn
facts: memory, lessons, clock, timezone, user, connected apps and the
Preloader's matches. `tools_search` stays as the fallback when the Preloader
misses.

## Considered Options

- **Keep the inventory in the reminder and shorten it.** Rejected: the cost
  still grows with workspace size, and the model still has to find the right
  item itself.
- **Small core of tools plus `tools_search` only.** Rejected: every action
  turn pays one or more extra calls before the first write.
- **A small model on every turn.** Rejected: it adds about 0.5–1 s to every
  turn, even when keyword and embedding match is clear.

## Consequences

Answer quality now depends on Preloader recall. A miss makes the turn slower
through `tools_search`, but the turn still works. Preloader misses must be
logged so recall can be measured and tuned.
