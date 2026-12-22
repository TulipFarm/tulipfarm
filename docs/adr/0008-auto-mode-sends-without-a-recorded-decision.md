# 0008: Auto mode sends without a recorded decision

Status: accepted

## Context

Auto mode means that agents do not ask, in chat, in tasks or in scheduled runs. Before migration `0176`, API calls and MCP actions could only be sent when a person's decision was stored, so Auto still stopped on them.

## Decision

- No code path writes a decision for a person. The decision tables stay writable only by the `confirmation` role.
- Each gate reads the workspace's review mode itself, in the transaction that claims the action. The API call and MCP triggers check it again in the database.
- A stored rejection, an expired action and a changed digest still stop the action in Auto.
- When the mode changes from Auto to Ask, unsent actions go back to waiting for approval.
- API calls and MCP actions keep asking while a workspace is below version 176, because the older triggers refuse them.

## Consequences

A sent action with no decision row was sent by Auto. Audits must read the action and its receipt, not only the decision.
