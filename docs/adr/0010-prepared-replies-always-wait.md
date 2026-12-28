# 0010: Prepared replies always wait for a person

Status: accepted

## Context

A person can let the assistant check new messages in a connected app. It prepares a reply when someone needs an answer, and flags important messages that need no reply. Nobody asked for any single reply, and the text is based on messages that anyone can send. [0009](0009-auto-mode-covers-every-review-step.md) lets Auto send without asking.

## Decision

- A prepared reply waits in its owner's Inbox in every permission mode, including Auto. This is the exception to 0009.
- Code removes messages that never need a decision: spam, trash, the person's own messages, answered conversations and calendar notices.
- One model call then decides each remaining message: reply, needs attention, or ignore, with a confidence. It has no tools and does not write the reply. Below 0.75 confidence the message needs attention, so an unsure answer is never hidden and never drafted.
- A second call writes the reply. It has no tools, and the reply goes only to the sender of the newest message.
- Text from a message never becomes a link or a recommended link. The only link opens the conversation in its app.
- The reply is stored in TulipFarm, not in the app's drafts. The proposal to send is created on approval, from the exact text the person saw, so its short expiry does not limit how long a reply can wait.
- Just before sending, the server reads the conversation again. It sends nothing when the person has already answered or a newer message arrived.
- When a message asks to meet, code reads the busy times in the person's main calendar and picks free times in their meeting hours. The reply may offer only those times. Event names and guests are never read. If the calendar can't be read, the reply offers no time.
- The times come from the days the sender asks for first. Days the sender accepts only as a fallback are used when the first choice has no free time, and the rest of the week when neither has one.
- On approval, the offered times are checked again. If one is taken, or the calendar can't be read, nothing is sent until the person approves again.
- A send whose result is unknown is never repeated.
- The rules live in `@tulipfarm/messages`. Each app supplies an adapter that reads, checks and sends.
- People who agreed to replies for customers only must agree again before other messages are checked.
- The choice of when to be interrupted is stored per member and shared with the coach question. Personal memory keeps a readable copy; the stored row decides.
- An item and its settings belong to one member. Admins cannot read them.
- The server returns messages in the Inbox only to clients that ask for them, because older clients reject unknown item kinds.

## Consequences

Someone who wants replies sent without a review needs a workflow. Closed items keep no message or reply text. Every checked message costs one model call, so checks and automatic drafts have daily limits.
