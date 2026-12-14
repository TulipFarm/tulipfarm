# Diagnosing Saved Agents

## Inspection Sequence

1. Call `agents.list` (and `archived: true` if not found) to resolve `agentId`.
2. Call `agents.read(agentId)` to inspect instructions, model preference, skills, tools/scope, limits, and saved revision.
3. Call `agents.context(agentId)` to inspect policy, active activations, linked trigger Workflow (revision, generation, triggers), and Slack channel attachment status.
4. Call `agents.runs(agentId)` to inspect the requester's own recent runs (`scope: "owner-only"`).
5. Call `agents.run(agentId, taskId)` on a failing, paused, or waiting run to inspect `pauseReason`, `failureReason`, and recent tool-call outcomes.
6. If the agent has a linked trigger Workflow, also follow `references/workflows.md` for that `workflowId`.

## Privacy Boundary (Owner-Only Runs)

- `agents.runs` and `agents.run` only return runs owned by the requesting member.
- If `agents.runs` returns an empty list, never claim the agent has never run for anyone — explain that no runs owned by the requester were found and inspect the definition, policy, activations, and linked Workflow instead.

## Common Root Causes & Remediations

- **Missing tool grant or scope denial**: Tool call failed with access denied or tool unavailable. Compare the failed tool call against `agents.read` scope/tools and `agents.context`. Load `agent-authoring` to draft a permission update for review.
- **Paused / waiting on approval or browser handoff**: Report the exact `pauseReason` or waiting tool call (`waiting-approval`) and guide the user to resolve the pending approval.
- **Inactive agent or revoked activation**: Check `enabled` and `agents.context` activations. Load `agent-authoring` to prepare a reviewable fix.
- **Slack trigger not firing**: Check channel attachment status in `agents.context` and linked Workflow runs.
- **Limit exceeded (tool-call cap or active-time budget)**: Check `toolCalls` and `activeMilliseconds` against limits in `agents.read`. Offer options via `present.choice` (tighten instructions vs. raise limits) before loading `agent-authoring`.
