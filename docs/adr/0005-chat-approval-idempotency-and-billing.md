# Chat approval, external idempotency, and model billing

## Approval and trust boundaries for chat writes

Only a human's latest message authorizes a pending workspace authoring card.
Saving a draft without activating it is distinct from declining the request.
Trusted chat writes can still require explicit approval, and drafts produced
from untrusted sources cannot be written directly. Native approval receipts are
retained for subsequent choice pauses without making legacy raw callbacks
replayable.

## External tool and API call idempotency

Retried tool calls must not duplicate side effects: output identity derives
from the call ID, while authorization is rechecked at publication time. Runs
that cannot safely replay after a side-effecting tool call stop instead of
repeating hidden work. For outbound API mutations whose response is lost after
transmission may have occurred, the call remains recorded as `outcome-unknown`
or `sending` rather than resending automatically.

## Model fallback, billing, and plan sessions

Fallback routing is explicit and deliberate; subscription/plan models never
fall back to other routes. Answered calls whose usage is unmetered or
interrupted are billed using estimates, whereas refused or unanswered calls are
never charged. Partial usage chunks during streaming must never overwrite
accumulated usage totals. Plan-session tool result sizes are capped so Copilot
does not replace oversized payloads with temporary file paths inaccessible to
available tools.
