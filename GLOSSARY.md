# TulipFarm

Terms for how Bud, the in-app assistant, talks to a model.

## Language

### Requests

**Call**:
One request to a model.
_Avoid_: Round, step, request

**Turn**:
One user message and all the calls it causes.
_Avoid_: Chat, exchange

### Request parts

**Base prompt**:
The stable instructions, the same for every workspace.
_Avoid_: System prompt (too broad)

**Context block**:
Workspace data that changes rarely.
_Avoid_: Inventory dump

**Reminder**:
Data that changes from turn to turn, such as the clock and current state.
_Avoid_: System reminder, runtime context

**Always-on tool**:
A tool whose schema is sent on every call.
_Avoid_: Core tool

**Deferred tool**:
A tool whose schema is sent only after the model asks for it.
_Avoid_: Lazy tool, hidden tool

**Preloader**:
The step before a turn's first call that matches the user's message to workspace items and adds only the matches to the request.
_Avoid_: Gateway, router, tool discovery

### Replies

**Surface**:
The place a user talks to Bud, such as web, Slack or Telegram.
_Avoid_: Channel, platform, client

**Renderer guide**:
Instructions for building rich answers on one surface.
_Avoid_: A2UI prompt, generative UI guide

**Status card**:
A compact web answer that confirms an action with a badge, a link to the item and one line.
_Avoid_: Success message, toast

**Output style**:
A named voice preset a user picks for Bud's replies: Plain, Warm, Cool, Gen Z, ASD-STE100 or Custom.
_Avoid_: Tone, persona, voice

### Tasks, visibility & notifications

**Task Owner**:
The workspace member who created a task and controls its visibility and sharing settings.
_Avoid_: sponsor, task admin

**Task Visibility**:
The Google Docs-style access mode of a task: **Restricted** (**Only me** when no other people or teams are added, or **Specific people & teams** with `Can view` or `Can edit` access) or **Everyone in workspace**. Restricted tasks are strictly private; Workspace Admins cannot bypass them. A person named as assignee when the task is created, or later by the task's owner, gets `Can edit` access. Only the owner can assign a restricted task to someone who can't open it; an agent run can't do it for them.
_Avoid_: public, personal-vs-private split

**Task Watcher**:
A workspace member subscribed to updates on a task. Members are auto-watched when they create, assign, or comment on a task, and can explicitly watch or unwatch at any time.
_Avoid_: sponsor, follower, subscriber

**Expected Responder**:
A member who should receive a "Waiting for you" Inbox item and can answer an agent prompt or approval: **Task Watchers with `Can edit` access** for tasks, and the **Run Starter** (manual/event runs), **Workflow Owner** (scheduled/background runs), or explicit step approver for workflows.
_Avoid_: sponsor, run audience

**Execution Authority**:
The internal workspace member whose permissions and credits an agent run executes under. Never exposed as a user-facing concept and never used as the notification router for task input.
_Avoid_: task owner, expected responder
