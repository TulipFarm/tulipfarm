# 0009: Auto mode covers every review step

Status: accepted

## Context

[0008](0008-auto-mode-sends-without-a-recorded-decision.md) let Auto send API calls and MCP actions. Rows, tasks, plans, tables, skills, coding sessions, packages, disconnects and public apps still stopped for an approval, a save or an activation. The agent's own instructions also told it to ask.

## Decision

- Every review step reads the workspace's review mode on the server. In Auto it applies the work; in Ask it keeps its card.
- The runtime facts of each chat carry `permissionMode`. It only guides wording. The server checks decide.
- Auto applies rows, comments and reminders even when the chat used outside content, such as a web page. This removes a stop against prompt injection, and is the cost of never asking.
- A public app goes live with `approval_state='approved'` and no `approval_by`: policy approved it, not a person. An app an admin rejected stays blocked until an admin approves it; asking again does not clear the rejection.
- A coding session starts its plan, opens its pull request as ready and merges the commit it verified. If that commit is no longer the head, or after three merge conflicts, it stops and asks.
- A package installs after its last required answer. New workflows start active, and an edited workflow that was running keeps running.
- An agent that takes a Slack channel from another agent does so without a second confirmation, and Bud names the replaced agent.
- When several teams could give an agent access to a table, the agent author picks one instead of asking.
- The Google, Jira, Confluence and Trello screens send a write when the person submits it. Pressing the button is the approval of that exact action, so the server accepts it without a recorded decision. A rejected action never runs, and agents use a separate path that keeps the person's request to preview or wait.
- A waiting row card is settled when the same rows are written another way, so it cannot add them twice.
- Saved agents and workflow steps receive `permissionMode` too.
- A chat's own earlier table changes no longer block its next ones. Another chat's change still does. Reading a table waits up to 20 seconds for a change the same chat queued.

## Not affected

- Authorization, source-data permission, spending limits, provider sign-in and secret entry.
- A stored rejection, an expired action and a changed digest.
- A request in the current message to preview, draft or wait. For outside sends and coding runs, such a request lasts until the person releases it.
- Skill safety findings, required package questions and the choice between several matching skills.

## Consequences

Work without a decision row, or with a null approver, was done by Auto.
