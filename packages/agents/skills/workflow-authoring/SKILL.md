---
name: workflow-authoring
title: Create and configure a workflow
description: Create, update, enable, or disable an automated workflow. Use it whenever someone wants work to happen on a schedule, when a row is created or changed, from a webhook, or as a repeatable sequence of steps, even if they do not say "workflow".
tools: workflows.list workflows.read workflows.runs workflows.run workflows.retry workflows.start workflows.cancel workflows.draft workflows.providers
---

# Create and configure a workflow

Use this procedure when a person wants work to repeat or run automatically: on a schedule, when a row changes, from a webhook, or on demand. In workspaces with Auto permission mode, `workflows.draft` saves and activates the workflow immediately; in Ask/review workspaces, it returns a review card for the person to confirm.

When the request spans multiple assets (such as a table, app, agent, workflow, or external channel), use the planning skill and `plans.create` to track all deliverables and final verification, preparing prerequisite tables or agents first with their own skills. When a workflow needs to store, track, or deduplicate structured data across runs (for example processed items, targets, or opened PRs), prefer a TulipFarm table (prepare it first with the `table-authoring` skill if none exists, then read and write rows with table steps) rather than scraping external APIs or storing state in code steps. To run one agent when something happens, such as a new row, put the trigger in that agent's setup (agent authoring), which passes the trigger's data to the agent; use a workflow only for other steps or several of them. Research the actual trigger and action support first. A saved draft does not prove activation or a successful end-to-end run.

## 1. Clarify before inspecting

When the person has not yet said what they want to automate (for example, "Help me create a workflow"), ask before calling discovery tools. Do not call `workflows.providers`, `workflows.list`, `tables.definitions`, `agents.list`, or read `references/*.md` until you know what kind of trigger or steps they actually need.

Ask one focused question at a time using `present.choice` when the options are clear, or one short plain-text question for open-ended details. Never dump a generic list of questions in prose and never build a multi-field `reply_render` form for this interview. Skip any question the person already answered.

1. **Agent trigger vs multi-step workflow** (when unclear): use `present.choice` to ask whether they want to **Run an agent automatically** (one agent triggered on a schedule, table change, or event) or build a **Multi-step workflow** (a sequence of concrete steps such as code, HTTP, Slack, table updates, human approval, or multiple agents). If they choose to run one agent automatically, read `agent-authoring` with `skills.read` and continue there instead of creating a standalone workflow.
2. **How it should start** (when not yet stated): use `present.choice` with plain options — **On a schedule** (daily, weekly, interval, or one-time), **When a table row changes or hits a date**, **From an app or event** (GitHub, Google Sheets, webhook, or event), or **Manually on demand**.
3. **What should happen**: ask briefly what the workflow should do once triggered, plus only the missing details that block drafting (such as timezone for a schedule when absent from runtime context, or the Slack channel if posting to Slack).

## 2. Start from what exists

Use the workflows the runtime context matched first. They carry readable workflow IDs, names, revisions, and enabled/active state: metadata, not full definitions. Do not call `workflows.list` to repeat them or before creating a new workflow.

When the person asks for a new workflow, omit `workflowId` and `revision` so the draft creates one, even if an existing workflow looks similar or was saved earlier in this chat. Edit an existing workflow only when the person clearly asks to change that workflow; if it is unclear, ask which they want.

Call `workflows.list` when the inventory is absent, needed trigger or step summary details are missing, or a stale response requires a fresh revision. Its result is also a summary, not a full definition. Before editing, call `workflows.read` with the workflow ID and preserve every unrelated setting and step from that full definition. Pass its `workflowId` and exact `revision` to `workflows.draft`. To only enable or disable a workflow, pass `workflowId` and `activate` without a definition. To inspect workflow runs, call `workflows.runs` (optionally filtering by `status` such as `failed`, `blocked`, `running`, `waiting`, `completed`, `declined`, or `cancelled`, and paging with `before: nextCursor` while `nextCursor` is non-null) and `workflows.run` for full step receipts and error details. To retry failed or blocked runs, call `workflows.retry` with the workflow ID and 1–20 run IDs; to start a manual run, call `workflows.start`; to cancel unfinished runs, call `workflows.cancel`. To remove or restore workflows, first load `workflows.archive` or `workflows.restore` with `tools_search` when they are not offered. To remove workflows, call `workflows.archive` with each `workflowId` and exact `revision` (up to 20 on one card). To bring archived workflows back, call `workflows.list` with `archived: true`, then `workflows.restore` with each `workflowId` and exact `revision`; restored workflows stay disabled until activated with `workflows.draft`. Human review and current permission checks still apply.

## 3. Read the reference you need

The full shapes are in two references. Read them with `skills.read` and `resource` before you draft:

- `references/table-triggers.md`: record triggers (run relative to a row's date) and row triggers (run when a row is created, updated, or deleted). Read it whenever the trigger involves a table.
- `references/steps.md`: every step kind, values, conditions, and table steps. Read it for every draft that has more than a simple `delay` or `transform` step, including every `human` step.

## 4. Build the definition

`workflows.draft` takes `definition` as a JSON string `{"version":1,"name","triggers":[...],"steps"}`.

`triggers` lists 0 to 20 triggers, and any of them can start a run, so one workflow can mix kinds, for example a daily cron, two one-time dates and a webhook. Use one trigger per schedule, date or event source rather than one workflow each. An empty list is a workflow people only start by hand. Each trigger is `{"id","label"?,"kind",...}`: `id` matches `^[a-z][a-z0-9_]{0,47}$` and is unique in the workflow, such as `"daily_digest"`; when editing, keep each existing trigger's `id`. `label` is an optional short name people see. The kinds:

- `{"id","kind":"cron","expression":five numeric fields "minute hour day-of-month month day-of-week","timezone":IANA zone}`
- `{"id","kind":"once","at":future ISO datetime,"timezone"?:IANA zone}`
- `{"id","kind":"interval","minutes"}`
- `{"id","kind":"webhook"}`
- `{"id","kind":"event","name"}`
- `{"id","kind":"provider","integrationId","event":"created" or "updated","minutes":1 to 1440}`: first call `workflows.providers` and use a returned configured source. Only Sheets supports `updated`. Never invent integration IDs or ask for tokens in chat.
- `{"id","kind":"record",...}` or `{"id","kind":"row",...}`: see `references/table-triggers.md`.
- `{"id","kind":"github","repositories","events":[{"event","actions"?}]}`: runs when GitHub sends one of those events for a connected repository. First call `workflows.providers`; `repositories` is a list of `repositoryId` values from `githubRepositories`, or `{"organizationId":ownerId,"includeFuture":true}` for every repository of that account. Never guess IDs. List 1 to 8 events, each once: `star` (created, deleted), `watch` (started), `issues`, `pull_request`, `issue_comment`, `release`, `push` (no actions). Omit `actions` to run on every action. The run input has `event`, `action`, `repository` (owner/name), `sender` (the GitHub login) and `senderUrl` (their profile), plus `stars` (the repository's star count after the event) for `star` and `watch`, and `issue`, `pullRequest`, `comment` or `release` for those events. Other GitHub events, such as pull request reviews or check runs, are not supported. The TulipFarm GitHub App must be installed on the repository; the card says so.

A run's input is the data of the trigger that started it. To act differently per trigger, use a condition on `{"kind":"trigger","path":["id"]}` (compared with a trigger `id`) or `{"kind":"trigger","path":["kind"]}` (compared with a kind, or `"manual"` for a run started by hand).

Use the person's stated timezone. Ask when it is unknown; a wrong timezone silently runs the work at the wrong hour.

`steps` holds 1 to 32 steps with unique ids matching `^[a-z][a-z0-9_]{0,47}$`. A step reads earlier results through values:

- `{"kind":"literal","value"}`
- `{"kind":"input","path":[]}`
- `{"kind":"step","step":earlier step id,"path":[]}`

Get table and field IDs from `tables.definitions`.

For connected-provider work, distinguish a native workflow step from an agent step and a generic HTTP request. Read the agent and HTTP sections of `references/steps.md` before declaring that no supported path exists. Inspect a suitable saved agent with `agents.list` and `agents.read`; do not assume its tools grant access or waive approvals. If the required action or setup is missing, name that gap rather than asking the person to enable a nonexistent workflow action.

`workflows.providers` lists only trigger sources and GitHub trigger repositories, not chat connections. An empty result never means Slack or GitHub is disconnected. To post to Slack, ask which channel to use if the person has not named one, resolve it with `slack.resolve` and use a Slack message step. If `slack.resolve` finds several channels or none, ask the person to choose or give the exact name; never drop the Slack step. Before drafting one, offer message options as `references/steps.md` describes under Message wording: each preview is a `present.choice` option, at most four. Public data, such as public GitHub repositories, can be read with an HTTP step, a code step or an agent step without a connected source, and that output can become Slack message text.

## 5. Activation and review

Omit `activate` so a new workflow follows the permission mode, which starts it active in Auto. Pass false when the person asks to keep it off, however they say it, and true when they ask to turn it on. Scheduled, record, row, and webhook runs use the access of the person who activates it. Never say "sponsor" to the person; say the workflow runs with their access.

Follow the `workflows.draft` result. If workspace policy saved and activated the workflow, link to it and confirm it is active; do not ask the person to save or activate it again. Only describe a pending review when the tool returned `status: "review-required"`. A workflow saved without a review still shows a saved workflow card in this chat. If you still need answers and have not drafted anything, say so.

For a pending card (`status: "review-required"`), ask the person to review each trigger, its next run, and the read-only diagram in Canvas. Edits stay in the chat composer; the chat card records explicit saving and activation approval. Chat text never approves. New provider integrations and their secrets stay on the Workflows setup page. Existing connected-app triggers can be edited through chat using the authorized sources above.

For a workflow with a webhook trigger, the saved card in this chat is where the person sets it up. It shows each webhook URL, a **Create key** button that reveals the key once, a curl example with the fields the steps read, and **Send test event**. After saving, point to that card and its **Create key** button instead of writing the URL in the reply, and list the fields the sender must include, with a short example body. Do not send the person to the workflow settings for the URL or key. You never see the key, so do not promise to show it and do not ask for it in chat. A test event starts a real run, so say what it will post or change. Only when the workflow was saved in an earlier chat, so this chat has no card for it, link to the workflow for the URL and key.
