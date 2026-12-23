# Diagnosing Workflows

## Inspection Sequence

1. Call `workflows.list` (and `archived: true` if missing) to resolve the target `workflowId`.
2. Call `workflows.read(workflowId)` to inspect the active definition, trigger, overlap policy, steps, provider bindings, and enabled state.
3. Call `workflows.runs(workflowId)` to inspect recent runs, statuses, timestamps, and top-level errors.
4. Call `workflows.run(workflowId, runId)` on the latest failing, stuck, or skipped run to inspect step-by-step status, outputs, and exact failure codes.
5. When a provider/credential error appears, cross-check `workflows.providers`, `integrations.list`, and `secrets.list`.

## Common Root Causes & Remediations

- **`previous-run-unfinished` / overlap skip**: A prior run is still `running` or `waiting` while overlap policy is `skip`. Inspect the earlier active run with `workflows.run`. Offer to cancel the stuck prior run (`workflows.cancel`) or, if overlaps are expected, discuss overlap policy vs. step timeout via `present.choice` before drafting a revision with `workflow-authoring`.
- **Disabled or unactivated workflow**: `enabled: false` or draft not activated. Report exact state and prepare the activation or update via `workflow-authoring`. In Auto permission mode it applies at once; otherwise it waits on a review card.
- **Provider / auth failure (401/403, `reconnect-required`, missing secret)**: Cross-check `integrations.list` / `secrets.list`. Prepare `integrations.connect` for expired OAuth or guide the user to update the missing secret.
- **Step input/expression or schema mismatch**: Inspect the failing step's input/error in `workflows.run` and the target table/agent definition. Load `workflow-authoring` to prepare a targeted fix draft.
- **Transient upstream failure (429, 5xx, timeout)**: Confirm the definition is sound and prepare `workflows.retry` (in chat) or report transient failure (in background agents unless retry is explicitly authorized).
