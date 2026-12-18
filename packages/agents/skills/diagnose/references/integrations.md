# Diagnosing Integrations & MCP

## Inspection Sequence

1. Call `integrations.list` to inspect connected Google, GitHub, Atlassian (Jira/Confluence), and Trello accounts, their `state`, `needsAttention`, `reconnectReason`, granted `apps`/`sites`, and `ownership`.
2. Call `secrets.list` when a workflow or custom API call references a workspace secret.
3. Call `workflows.providers` when diagnosing a workflow provider binding failure.

## Common Root Causes & Remediations

- **`reconnect-required` or `sign-in-incomplete` (`needsAttention: true`)**: Credentials expired, were revoked, or sign-in never finished. Prepare `integrations.connect` for the affected app so the user can reconnect directly from the card.
- **Missing Google app scope**: The Google account is connected, but the required app (`gmail`, `google-drive`, `google-calendar`, `google-sheets`, `google-docs`, `google-slides`) is not in `apps`. Prepare `integrations.connect` for that specific app.
- **Personal vs. business/shared ownership mismatch**: A scheduled Workflow or shared Agent cannot rely on an unshared personal connection. Explain the ownership mismatch clearly and offer options via `present.choice`.
- **Missing or misnamed workspace secret**: Compare the secret name referenced by the workflow/tool against `secrets.list` (never ask for or echo secret values in chat).
- **External provider outage / rate limit (429 / 5xx)**: Distinguish provider-side throttling or outage from broken auth; recommend waiting/retrying rather than disconnecting a healthy integration.
