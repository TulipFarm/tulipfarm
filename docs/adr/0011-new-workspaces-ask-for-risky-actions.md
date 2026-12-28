# 0011: New workspaces ask for risky actions

Status: accepted

## Context

New workspaces started in Auto, which applies every review step without asking ([0009](0009-auto-mode-covers-every-review-step.md)). Nothing an agent sent, shared or deleted waited for a person, even when the chat had read a web page or an email that could steer it. The README promises that people review the changes that matter.

## Decision

- A new workspace starts in **Ask for risky actions**. Adding and updating rows and saving drafts still run. Sending, sharing, publishing and deleting wait for a person, and so does anything the server can't classify.
- Migration `0204` sets the mode while a workspace is being created, before its provisioning marker is written. Workspaces that already exist keep the mode they have.
- Auto stays available. An admin chooses it in Settings, and 0009 then applies unchanged.

## Consequences

New workspaces see approval cards that older workspaces in Auto don't. Steps that skip review only in Auto, such as API calls that write, connected app actions, GitHub changes and plans, ask too. An unattended run that reaches a risky action can stop and wait for a person instead of finishing.

Code and tests must not assume that a workspace is in Auto because nobody chose a mode.
