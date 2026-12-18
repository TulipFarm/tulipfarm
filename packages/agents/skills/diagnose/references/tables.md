# Diagnosing Tables & Schema

## Inspection Sequence

1. Call `tables.list` to verify the table exists and is visible to the requester.
2. Call `schema.context(tableId)` to inspect exact field IDs, labels, types, options (select/status), relations, and constraints.
3. When a Workflow or Agent write failed against a table, compare the failing payload from `workflows.run` or `agents.run` against the exact schema returned by `schema.context`.

## Common Root Causes & Remediations

- **Field type or option mismatch**: A workflow/agent wrote an invalid status option, wrong field ID, or mismatched value type. Cite the exact field ID and allowed options from `schema.context`.
- **Missing column or renamed field**: Load `table-authoring` to prepare a reviewable schema update, or `workflow-authoring` / `agent-authoring` if the caller's mapping is stale (use `present.choice` if either side could be changed).
- **Permission / review policy block**: Explain whether the requester or agent lacks write/delete permission or whether untrusted-content review policy requires human approval.
