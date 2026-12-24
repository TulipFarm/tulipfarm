# Task Visibility, Watchers, and Expected Responders

We decoupled task visibility and notification routing from workspace-wide table reads, agent execution authority (`sponsor_membership_id`), and workflow history audiences (`tf_workflow_run_audience`).

## Context

Previously, board-created tasks defaulted to workspace-wide visibility (only Bud chat tasks wrote to `tf_private_tasks`), every waiting task appeared in a "Needs you" board column for all members, agent `escalationPolicy` replaced the task sponsor on routine questions, and workflow Inbox / "For you" items fanned out to everyone who could view run history or read a workflow.

## Decision

1. **Google Docs-style per-task visibility (`tf_task_access` + `tf_task_grants`):** Tasks use `Restricted` (`Only me` when no people/teams are granted, or `Specific people & teams` with `read` / `write`) vs `Everyone in workspace`. New tasks default to `Only me`; subtasks created inside a parent default to the parent's visibility and remain independent thereafter. Naming a person as assignee while creating a task gives them `write` access to that task only and notifies them, on every create route, when the writer may also update tasks. The New task form skips this when its creator removes the assignee from sharing. Assigning someone to an existing task does not change its visibility, and a person who still cannot see the task is never notified. `Only me` is strictly private — Workspace Admins cannot bypass it. Existing `tf_private_tasks` rows stay `Only me`, and existing non-private tasks stay `Everyone in workspace`.
2. **Task Watchers (`tf_task_watchers`) own task notifications:** Members are auto-watched on create, assign, or comment (with explicit Watch / Unwatch). Agent-created tasks auto-watch the initiating human. Routine agent `waiting` Inbox items and clarification/approval eligibility route strictly to **Watchers with `write` access**; `sponsor_membership_id` remains strictly internal Execution Authority, and agent `escalationPolicy` applies only to unattended agent-created tasks with no human watchers (never bypassing task visibility).
3. **Scoped Workflow Inbox and "For you" notifications:** Workflow waiting/failed notifications in Inbox and "For you" route strictly to the Run Starter (manual/event runs), Workflow Owner (scheduled/background runs), or explicit step approver — never to `tf_workflow_run_audience` or all readers.
