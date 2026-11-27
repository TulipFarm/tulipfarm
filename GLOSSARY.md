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
