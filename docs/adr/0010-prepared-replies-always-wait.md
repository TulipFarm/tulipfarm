# 0010: Prepared replies always wait for a person

Status: accepted

## Context

A person can let the assistant look for customer emails they have not answered and write a reply to each. Nobody asked for any single reply, and the text is based on mail that anyone can send. [0009](0009-auto-mode-covers-every-review-step.md) lets Auto send without asking.

## Decision

- A prepared reply waits in its owner's Inbox in every permission mode, including Auto. This is the exception to 0009.
- Code decides which conversations are unanswered. The model only decides whether the sender is a customer and writes the text. It has no tools, and the reply goes only to the sender of the newest message.
- The reply is stored in TulipFarm, not in Gmail drafts. The Google proposal is created on approval, from the exact text the person saw, so its short expiry does not limit how long a reply can wait.
- Just before sending, the server reads the conversation again. It sends nothing when the person has already answered or a newer message arrived.
- A send whose result is unknown is never repeated.
- The choice of when to be interrupted is stored per member and shared with the coach question. Personal memory keeps a readable copy; the stored row decides.
- An item and its settings belong to one member. Admins cannot read them.
- The server returns prepared replies in the Inbox only to clients that ask for them, because older clients reject unknown item kinds.

## Consequences

Someone who wants replies sent without a review needs a workflow. Closed items keep no message or reply text.
