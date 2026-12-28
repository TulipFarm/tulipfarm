# 0009: Auto mode covers every review step

Status: accepted

## Context

[0008](0008-auto-mode-sends-without-a-recorded-decision.md) let Auto send API calls and MCP actions. Rows, tasks, plans, tables, skills, coding sessions, packages, disconnects and public apps still stopped for an approval, a save or an activation. The agent's own instructions also told it to ask.

## Decision

- Every review step reads the workspace's review mode. In Auto it applies the work; in Ask it keeps its card. Steps that agents take read it on the server. Confirmations on a screen read it in the browser, and ask when it cannot be read; the server still checks what the person may do.
- The runtime facts of each chat carry `permissionMode`. It only guides wording. The server checks decide.
- Auto applies rows, comments and reminders even when the chat used outside content, such as a web page. This removes a stop against prompt injection, and is the cost of never asking.
- A public app goes live with `approval_state='approved'` and no `approval_by`: policy approved it, not a person. An app an admin rejected stays blocked until an admin approves it; asking again does not clear the rejection.
- A coding session starts its plan, opens its pull request as ready and merges the commit it verified. If that commit is no longer the head, or after three merge conflicts, it stops and asks.
- A package installs after its last required answer. New workflows start active, and an edited workflow that was running keeps running.
- An agent that takes a Slack channel from another agent does so without a second confirmation, and Bud names the replaced agent.
- When several teams could give an agent access to a table, the agent author picks one instead of asking.
- The Google, Jira, Confluence and Trello screens send a write when the person submits it. Pressing the button is the approval of that exact action, so the server accepts it without a recorded decision. A rejected action never runs, and agents use a separate path that keeps the person's request to preview or wait.
- A waiting row card is settled when the same rows are written another way, so it cannot add them twice.
- The agent, workflow and skill screens apply a saved change to something already running with one press, and turn it on or off without a second dialog. If an earlier saved change is not live yet, the screen keeps its separate step, so one small save cannot publish the rest. Saving execution settings with execution on, for an agent with no active version, also activates its saved instructions. Changing who sees scheduled runs keeps a workflow on when no earlier saved change is waiting; otherwise it pauses until someone activates it. Turning on a disabled workflow stays a separate choice.
- A prepared or edited social post is scheduled at once. Its decision has no approver, because policy approved it. It still waits when a person must fill in the channel's own choices, when its sources block it, or when the approval step fails. Sending the same request again never approves a later edit.
- Assigning a private task to someone without access shares it with them, and a preference Bud suggests is saved with Undo. Moving a chat to a project states who can read it instead of asking for a tick.
- A saved agent that runs in the background writes to Jira, Confluence and Trello without a card, as it does in Google.
- Undoing a table's last schema change is approved for the person who asked. It still waits when the undo removes a field or turns times into dates.
- Activating or publishing an operation is one press, and its drafts arrive as assigned work instead of approvals. It still shows the review when its rules overlap other rules.
- Moving or restoring a file is one press when nobody gains, loses or changes access, and no team does either, even one without members. Otherwise the person sees the change first.
- Improved agent instructions replace the draft text, with Undo.
- The public MCP server tells the client not to ask for confirmation again.
- When a workspace admin shares a data view with a public app, that share also approves it, in the admin's name. A share by an editor who isn't an admin still waits for one. The chat agent can create, share, approve and stop sharing data views with the person's own access. In Ask, it shares or approves one only after the person says yes to a reply that names the table; in Auto it does not ask.
- A personal MCP server works in its owner's saved agents without being allowed first. Choosing it there records the approval, so agents that already use it keep working after going back to Ask.
- Deleting, archiving, removing, disconnecting and changing someone's access take one press, even when they can't be undone. The question comes back only when the first try fails. Closing or leaving a workspace still asks, and so does a screen where the person must choose or fill in something.
- Saved agents and workflow steps receive `permissionMode` too.
- A chat's own earlier table changes no longer block its next ones. Another chat's change still does. Reading a table waits up to 20 seconds for a change the same chat queued.

## Not affected

- Authorization, source-data permission (except the admin's own data view share above), spending limits, provider sign-in and secret entry.
- A stored rejection, an expired action and a changed digest.
- A request in the current message to preview, draft or wait. For outside sends and coding runs, such a request lasts until the person releases it.
- Skill safety findings, required package questions and the choice between several matching skills.

## Consequences

Work without a decision row, or with a null approver, was done by Auto. An undone schema change is the exception: its decision names the person who asked for it.
