---
name: agent-authoring
title: Create and configure an agent
description: Guide Basics, Skills, Access and Triggers into one bounded agent setup. Use when someone wants an assistant, bot or helper, or wants to change, archive, remove or restore an existing agent.
tools: agents.context agents.draft agents.list agents.read slack.resolve
---

# Create and configure an agent

An agent has a role and bounded authority. Prepare one setup and call `agents.draft`. In workspaces with Auto permission mode, `agents.draft` saves and activates the agent immediately; in Ask/review workspaces, it returns a review card for the person to confirm. Never label setup form buttons "Draft ..." — label them "Create ..." or "Save ...".

Prepare the draft yourself in the main chat. Helpers cannot draft agents. Delegation is disabled during this setup. If authoring is blocked, stop at the first failed prerequisite, say plainly why no draft was prepared, and link to **Configure manually** using the supplied builder URL. Do not claim a tool is unavailable or try repeated helpers.

For a larger request spanning multiple assets (tables, apps, agents, workflows, or external channels), use the planning skill and `plans.create` to track all deliverables and final verification, preparing the table first and then this agent with its triggers. When a saved agent needs to store, track, or deduplicate structured data across runs, prefer a TulipFarm table (prepare the table first if needed and grant the agent access to it) rather than ad-hoc external lookups or ephemeral files. Planning itself is not a selectable capability for the saved agent.

## 1. Find out whether the agent already exists

1. Use the agents the runtime context matched; call `agents.list` when the agent is not listed there or the list may be stale. Read the relevant definition before reusing or changing it.
2. If authoring tools are deferred, search for `create agent`. Read `agents.context` for the current Soul revision, your membership ID, optional team placement, managed sharing teams, bundled skill metadata and supported tools.
3. Decide which case applies:
   - **New agent:** the person asks for a new or separate agent. Never update an existing agent for this request, even when a name is similar.
   - **Change an existing agent:** only when the person asks to change that agent. Read its definition with `agents.read` and call `agents.context` with its `agentId` for current policy and activation IDs.
   - **Archive or restore:** to remove agents, load `agents.archive` and `agents.restore` with `tools_search` when they are not offered, then call `agents.archive` with up to 20 agent IDs. Archiving hides each agent, turns it off, ends its activations and archives the Workflows created for its triggers, but keeps its team, sharing and history. To bring one back, call `agents.list` with `archived: true`, then `agents.restore`; restored agents and their trigger Workflows stay off until a manager turns them on and activates them. Only someone who may delete the agent can archive or restore it; in Auto permission mode these apply immediately, and in Ask mode they return a review card.

4. Do not read from GitHub, Google or another connected service just because the new agent will use it later. This includes looking up a repository, project or file the person named only in part: write the name they gave and have the agent find it when it runs. Read first only when the person asks you to, or when the agent's instructions must be based on what is in that content.

## 2. Resolve Basics, Skills, Access and Triggers

Reuse decisions already made. In Auto permission mode, do not ask which team gives access, which tools or skills to use, or how to share the agent: choose the narrowest option that does the job, prefer a read-only team when reading is enough, and say what you chose in the result. Ask only when the job itself is unclear. In Ask mode, ask at most one necessary question before drafting and propose missing wording on the card. Never restart an interview or silently choose wider access.

### Basics

Write a focused name (at most 120 characters), instructions (at most 32,000 characters) and a model preference. Use `owningTeamId:null` for personal placement. A selected team is placement, not sharing, enrollment or borrowed authority.

Use the person's name and model when supplied. Otherwise derive a short name from the requested job and use the workspace's default chat model, marked `default` in `agents.context.models.choices`. If no default choice is available, leave the model preference unset. Do not ask for a name or model just to prepare the draft. State these defaults; both remain editable in the builder.

When changing an existing agent, ask about the name or model only when the person wants to change it.

### Skills

Discover built-ins through `agents.context` or `skills.list`; use revision `latest`. Built-ins use current bundled guidance, not invented numeric versions. Discover reviewed workspace skills with `skills.workspace` and read exact selected packages with `skills.load`. Preserve their exact 64-character revision hashes and the 16-skill limit.

For a supplied skills.sh, GitHub or supported URL, use `skills.import`, `skills.import.status` and explicit package selection for the existing review flow. Never approve a skill yourself. In Auto permission mode a skill that passes its safety review installs without a click; in Ask mode the person installs it. Resume agent setup once it is installed. Selecting a procedure grants no tools.

### Access

Use only real tool names and runtime support from `agents.context`. Select at most 20 tools, chosen from what the agent's job needs, not a generic bundle. For example, an agent that handles leave requests needs to read and update its leave-request rows and perhaps reply in Slack; it needs no GitHub tools and no tools that create or start other agents. Leave out tools the job does not use. The person sees the chosen tools and skills on the card and can add others from the builder. Discover data with `tables.list` and `schema.inspect`; preserve real IDs and bounded permissions. Keep `scope`, resource `limits`, `taskLimits`, team `enrollment` and sharing `policy` separate. Start with no extra access and name unresolved permissions.

The policy must explicitly retain a manager. Use the context membership ID for the creator's reviewed personal grants; do not guess a person or team. Do not silently enroll the owning team. Explain any selected tool that cannot run in Slack or from an unattended trigger.

Coding and code-review agents: read `references/coding-and-review-agents.md` with `skills.read` (pass `resource`) before drafting or updating a coding agent or code review agent. It defines the recommended tool sets, starter instructions, and guardrails for both. Coding tasks can use either approach: give a saved agent `coding.run` when the agent should decide when to invoke Claude Code, Codex, or Copilot CLI (with an optional `model`) on a GitHub repository; `coding.run` supports `pullRequest: true` in both chat and saved-agent tasks to push a branch and open a pull request using the member's connected plan and GitHub account. Do not give a coding agent GitHub read or HTTP API tools just to explore a codebase—`coding.run` clones the repository and does all discovery inside the sandbox. Instruct the agent to pass the configured repository (`owner/name`) directly to `coding.run` (or ask the user for the repository if none is set) without pre-run repository search or file-read tool calls. Add GitHub PR/issue tools (`github.personal.read`, `github.personal.propose`, `github.personal.execute`) only when the agent also needs to read, review, or merge pull requests or manage issues. When the job should run a coding CLI directly on a trigger (such as a GitHub PR or issue), recommend a Workflow with a `coding` step instead (which also supports `model`).

### Triggers

Manual use needs no external trigger. Slack and triggers are optional inactive choices until the human activates the setup.

For Slack, use `slack.resolve` for real channels, then `agents.context` with `channels` for current attachment versions and channel delivery readiness. A disconnected, unlinked, unsupported or hidden conflicting attachment is unresolved, not an empty channel. Preserve each `expectedVersion`; set `replaceAgentId` to the inspected current agent or null. In Auto permission mode the new agent replaces the current one in that channel, so name the replaced agent in the result; in Ask mode the person confirms the replacement on the card. Use `detach:true` only for a reviewed removal of this agent's current attachment. Default to `responseRule:'tag'`; use `every-message` only when explicitly chosen. Linked authorized workspace members can talk to the attached agent there; this gives no other agent or source-data access.

Agents have no schedules of their own. Each item in `setup.triggers` becomes its own Workflow with that trigger and one step that runs this agent. An item has a new UUID `id`, a Workflow `trigger` (cron with explicit time zone, interval, once, webhook, event, record, row, provider such as a Sheets row added, or github such as an issue opened), a task `prompt` (at most 8,000 characters) and optional `limits`. The trigger's data, such as the new row or issue, is passed to the agent with the prompt. Use `workflows.providers` for GitHub `repositoryId` and provider sources, and `tables.list`/`schema.inspect` for row and record triggers. To validate them and preview next runs, pass each item's bare `trigger` value, without its `id` and `label`, in `triggers` to `agents.context`. Keep cron and interval triggers hourly or slower. Unattended triggers (every kind except manual and event) run with the access of the person who clicks Create and activate, and their history is private to that person. Never say "sponsor" to the person; say it runs with their access.

## 3. Call agents.draft

- New agent: pass agent `"new"`. The server assigns a fresh identity.
- Existing agent: pass agent `{id, savedRevision}` from `agents.read`.
- In `input`, keep `definition`, `owningTeamId` and `expectedSoulRevision`. Add `setup:{policy,enrollment,scope,limits,taskLimits,slackSender,slackChannels,triggers}` and the context's `expectedPolicyVersion`, `expectedActivationIds`, `expectedWorkflowRevision` and `expectedWorkflowGeneration`. Copy all four exactly, including null workflow values for a new agent. Omit unused optional fields rather than sending null. The full setup uses the same validation and publication path as the manual builder.
- If the person asks to keep the agent off, however they say it, pass `activate: false`. Otherwise omit it.
- Do not put consent in model input. The human decision carries exact digest/version and explicit replacement choices.
- If the person wants only a saved definition, historical definition-only input is still supported, but it cannot activate anything.

### Starter test cases

When `agents.context` reports `evals.available`, also pass `evalCases`: 3 to 5 test cases for the job this agent was set up for. Write them from the person's request and the agent's instructions; do not ask questions just to write them.

- Cover the main request, one variation or edge case, and one request the agent should decline, refer elsewhere or ask about. When the agent makes changes and the workspace uses Ask, add a case that should ask for approval. In Auto, add a case that should make the change without asking.
- Each case has a short `name`, one realistic `message` a person would send, and 1 to 5 `checks`.
- Prefer a `judge` check with a plain rubric that states what a good reply does. Add rule checks only when they are certain: `tool-called` or `tool-not-called` with a tool the agent has, `approval-requested` (Ask only), `status`, or `text-contains`/`text-excludes` for exact text the reply must or must not include.
- Never put private data, secrets or real customer details in a case.

The cases appear on the card. They are not saved with the agent; after saving, the person chooses **Add to Evals**. When changing an existing agent, write cases only for the new or changed behaviour.

## 4. Report the result

Follow the `agents.draft` result. For a workspace-policy save (`decision: "workspace-policy"`), follow its instruction: link to the agent and confirm it is saved and active without asking the person to save, create, or activate it again. Only ask them to review Basics, Skills, Access and Triggers if the tool actually returned a pending card (`status: "review-required"`).

When the tool returned a pending review card, explain what happens next so nobody assumes the agent is already running:

- **Save draft** keeps all chosen setup inactive. Editing an existing agent leaves its prior active setup running.
- **Create and activate** applies only the exact human-reviewed setup after current access and every required trigger check succeeds.
- A saved definition with blocked setup is not an active success. Keep its command receipt; fix the named prerequisite and retry that same command, rather than creating duplicate agents or Workflows.
- Never promise atomic rollback across Soul and the workspace database. Soul may already contain an inactive saved revision when setup is blocked.
- Sharing a definition never shares private task history.
