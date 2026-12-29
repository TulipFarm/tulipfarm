# Changelog

All notable changes to this project are documented in this file. The format is
based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
uses [Calendar Versioning](https://calver.org/) in the format `YYYY.M.D.N`: the
release date, then the release number on that day (for example `2026.10.19.1`).
One version identifies all apps and images of a release.

## [Unreleased]

### Added

- `tulipfarm upgrade` in CLI 0.1.8 also updates the CLI, using the method it was
  installed with: the install script, apt or npm. If that fails, it prints the
  command to run and still upgrades the app. Older CLIs need one manual update
  first.
- The `tulipfarm` CLI 0.1.7 sends TulipFarm one event after a new install and
  after each successful `tulipfarm upgrade`: install or upgrade, date and time,
  and operating system. Set `TULIPFARM_TELEMETRY=0` or `DO_NOT_TRACK=1` to turn
  it off. The running app still sends nothing.
- Workspace admins can choose the model that writes Coach's Inbox suggestions
  in Settings → Models. The default stays the deployment's `recommendation`
  model, and Coach returns to it when the chosen model is unavailable. The API
  now needs the worker's `RECOMMENDATION_MAX_INPUT_BYTES`,
  `RECOMMENDATION_MAX_OUTPUT_TOKENS` and `RECOMMENDATION_MAX_RUN_PICO_USD` to
  offer models. Workspace migration 0184 adds the setting.
- Workspace admins can choose any available model, including a coding plan or
  API key, to summarize long chats in Settings → Models → Compaction. Workspaces
  that never saved a choice now use **Same as chat model**, with the
  deployment's `compaction` model as the fallback.
- Each person can choose an output style for Bud's replies in account
  settings. Workspace migration 0128 adds the setting.
- An extension can charge workspaces for storage and compute in credits by
  registering the new `resourceMeter` slot: database and object storage each
  day, agent-task and workflow step time, and sandbox hours it reports. The
  Usage page shows them as Storage and Compute, and shows an overdrawn
  balance. Without a meter, nothing changes. While a workspace's credits are
  used up, workflow steps wait and new hosted MCP servers don't start.
- People can rate a reply good or bad in chat. A rating is private to the person
  who gave it, and is deleted with the chat's content. Workspace migration 0199
  adds the table.
- Rating a reply now teaches the assistant. In a private chat, a bad response,
  or a good one worth keeping, becomes one short rule in that person's memory,
  for all chats or for one agent, and the next message after a bad rating
  sharpens it. The chat shows what was learned with **Undo**, and changing or
  removing the rating takes the rule back. Workspace migration 0200 adds the
  lessons table.
- Workspace admins can set how many sandboxes the workspace runs at once in
  Settings → Sandbox. The default is 10. When all are in use, more work waits,
  and a workflow code step waits up to 30 minutes. The limit applies when the
  deployment's execution backend supports it; local Docker doesn't. Workspace
  migration 0201 adds the setting.

### Changed

- A turning green ring circles an agent's picture while it is working, in the
  sidebar and beside **Thinking** in a chat.
- The live view of a code session shows a Copilot CLI command's output while the
  command is still running, about a tenth of a second after it is printed, and
  keeps its colors. Finished commands from every coding agent keep their last
  200 lines instead of 12, up to 320 KiB for a step.
- The worker deletes a removed workspace's sandbox cache, and retries while a
  sandbox still uses it.
- Bud opens a reply that needs work with a short message of its own, such as
  "Checking your agents now.", and that message stays above the answer. Agents in
  a reply show their picture and link to the agent. Rows and columns use the
  table component. A failed read that Bud recovers from no longer shows as a
  problem.
- Chat messages sit closer together, and your own messages use the agent's color.
  Copy, the message's date and the ratings are in a **…** menu beside each
  message. The model name, timings and request ID are no longer shown.
- The card for naming Bud has one list: the suggested names, then a row to type
  your own.
- Short chats start at the bottom, just above the message box, instead of at the
  top of the page.
- Chat no longer shows tool calls. While Bud works, one line says what it is
  doing, such as "Checking the Orders table", and it goes away when the answer
  arrives. The "Tool activity" list, with its code and web page details, is
  gone from chat. Failed and denied steps still say what went wrong and what to
  do next. Task and workflow runs keep their step lists.
- In Auto mode, the agent, workflow, trigger and skill screens apply a saved
  change to something already running with one press, without a review dialog
  or a separate activation. The separate step stays when an
  earlier saved change is not live yet. Social posts are scheduled at once with
  no recorded approver, unless a channel needs a person's own choices; workspace
  migration 0185 allows this. The public MCP server no longer tells clients to
  ask for confirmation. Ask mode is unchanged.
- Runtime model lookups, bundle IDs, pricing revisions, token-plan fallbacks
  and probes, preloader model matching, evals defaults, and browser model
  labels now resolve from the active deployment model catalog and workspace
  settings instead of hardcoded model names, prefix regexes, legacy short plan
  IDs, or the frozen `legacy-models-2026-10-19.json` snapshot.
- Bud sends a much shorter prompt and keeps its cached prefix the same
  between turns. Rarely used tools load only when a request needs them; an
  attached or pasted file loads the import tools at once. Copilot keeps one
  session per chat and counts cached tokens once. A setup request for a
  workflow agent now takes 151k input tokens on GPT instead of 1.16M.
- Bud sets up tables, agents and workflows without a plan, reads each skill
  file once per turn, and stops a turn when the same write fails twice. A
  call with invalid arguments no longer stops the valid reads beside it.
- Grok runs with low reasoning effort so a step finishes within its timeout.
- Bud preloads at most 15 KB of deferred tool schemas per request, the
  likeliest first, and weighs them over six steps instead of three. A
  production workflow request had preloaded 53 tools (83 KB) into every step.
- A workspace can hold 10,000,000 Knowledge documents, up from 50,000. The
  byte and chunk limits are unchanged.
- The worker serves every Knowledge workflow (Google, Slack, GitHub,
  Atlassian, automatic integration Knowledge and Keep delivery) from the one
  `<TEMPORAL_TASK_QUEUE>-knowledge` task queue with a single Temporal worker,
  instead of one worker and queue per provider. The knowledge worker uses
  less memory and starts faster, and `pnpm build` now prebuilds the workflow
  bundles into `apps/worker/dist`, so workers no longer bundle workflow code
  at startup. When upgrading, terminate any Knowledge workflows still open on
  the old `-knowledge-<provider>` queues; the API's background sweeps start
  them again on the new queue.
- Keep now always holds personal memory, answers Knowledge search and recalls
  compacted chats, in every workspace; the `keep-memory` feature flag is
  removed. Nothing moves from the earlier memory: members start with empty
  memory in Keep. Without `KEEP_ENDPOINT`, personal memory reports that it
  can't be reached, chats aren't learned from, and Knowledge search uses the
  local search index. Documents Keep hasn't received yet, or refused, are
  still found through the local search index alongside Keep's results.
  Forgetting text from chat always asks first, and can't be undone. Undo and
  restore cards created by the earlier memory no longer change memory.
- The development and self-hosted Compose stacks run Keep as a `keep`
  service in its own `keep` database on their Postgres. `pnpm dev:setup` and
  `pnpm self-host:setup` set `KEEP_ENDPOINT` and `KEEP_TOKEN` for the API and
  worker; self-host setup also creates the Keep database and login and writes
  `keep.env`.
- The development and self-hosted Compose stacks run Keep 0.5.1. Knowledge
  search sends up to 20,000 readable documents in one call instead of 1,000,
  and splits the list for an earlier Keep. Knowledge imports no longer slow
  down as the number of waiting background jobs grows.
  Searches are faster in a workspace that holds a small part of a large vector
  table, and an abandoned search stops in Postgres.
- Large Knowledge imports reach Keep in batches of up to 100 small documents.
  Long documents, small changes and an earlier Keep still use one call per
  document.
- Replies in a compacted chat recall earlier messages through Keep's context
  route: only messages relevant to the question, each with its date. An earlier
  Keep still uses search.
- Agent lessons are saved in Keep one at a time instead of rewriting the whole
  file, so agents that finish together keep all their lessons. A repeated
  lesson now takes the newest wording. Saved lessons move over, with their
  dates, the next time an agent's lessons change. Saving a lesson needs Keep
  0.4.0; an earlier Keep still serves the saved ones.
- Background learning from private chats no longer writes personal memory.
  It suggests edits instead, each quoting the member's own words and naming
  the chat, and members confirm or dismiss them under Settings → Account →
  Personal memory. A suggestion goes out of date when memory changes and
  can't be confirmed until it is updated. Forgetting text deletes suggestions
  that hold it, and that chat won't suggest it again. Workspace migration
  0098 adds the suggestion tables.
- Agents and Bud show one still image, the TulipFarm tulip in a circle,
  instead of Sprout's animated monster avatars: in the agent list and editor,
  the builder preview, chat, subagent fan-out, workflow diagrams and the
  sign-in page.
- Bud's quick chat is hidden behind the `bud-quick-chat` feature flag, off by
  default: its launcher in the header or corner and the suggestions that open
  it. Bud's chat still opens as a full chat. Use
  `FEATURE_FLAG_BUD_QUICK_CHAT=true` to show it without a flag provider.
- Member plans are switched by workspace feature flags instead of deployment
  settings: `chatgpt-plan` and `copilot-plan` (on by default) and
  `claude-plan` (off by default). `CHATGPT_PLAN`, `CLAUDE_PLAN` and
  `COPILOT_PLAN` are removed; use `FEATURE_FLAG_CHATGPT_PLAN`,
  `FEATURE_FLAG_CLAUDE_PLAN` and `FEATURE_FLAG_COPILOT_PLAN` to override a
  flag without a flag provider. Members can still disconnect a plan while its
  flag is off.
- The web app keeps its page shell in a service worker, so a return visit
  starts without waiting for the server. The shell refreshes in the background
  and the next visit uses the new release.
- When TulipFarm refuses a Slack send from chat, the warning log now records
  where the refusal came from (`error.site`: function, file and line only), so
  the failing access check can be found without guessing.
- A model call may now write up to 16,384 output tokens, up from 4,096, within
  each model's own limit, so large replies such as a multi-table proposal no
  longer stop at the response limit. Credit holds grow to match; unused credit
  is still released.
- Chat tool search loads at most 32 KB of tool definitions per search, besides
  its best match. Common words such as "create" or "propose" only rank tools
  that match a more specific word, and smaller definitions win ties, so a
  search no longer loads large unrelated integration tools that slowed every
  later step of the reply.
- The model capability `reasoningEffort` sets the reasoning effort sent on
  every request to an OpenAI-compatible model. The shipped catalog sets it to
  the lowest value each model accepts (`none`, or `minimal` for `grok-4.6` and
  `low` for `gpt-6-astra`), so replies start sooner and cost less.
- A model call may now run for 2 minutes, up from 45 seconds, so slow models
  can finish long replies instead of timing out.
- Model calls are charged only when the provider answered. A call that timed
  out or failed before any response, or that the provider refused with an
  error, costs nothing. An answer without usable token counts is charged an
  estimate from the request and response size instead of the full reservation.
- A model response that arrives but can't be used now logs why it was rejected
  (`response.rejection`, such as `empty` or `tool-arguments`) and the
  provider's finish reason (`response.finish_reason`) on its `call_failed`
  line. Neither field contains prompt or response text.
- **Breaking:** one model catalog file configures every model. The shipped
  catalog is `packages/config/catalog/models.json`, in the
  [model catalog format](https://tulipfarm.ai/schemas/model-catalog.v1.json).
  `MODEL_CATALOG_FILE` (a path) or `MODEL_CATALOG` (the same JSON inline)
  replaces it entirely; setting both fails. It lists each model's provider
  routes, limits, capabilities and prices, the default model for new chats and
  agents, paused and hidden (`"selectable": false`) models, and the model of
  each role. A listed model whose provider key is unset stops startup, or is
  left out with `"missingKeys": "skip"`. Chats and agents on a model the
  catalog no longer lists move to the default model, and the web app says so.
  Without a `table-search` or `recommendation` model, that feature is off.
- **Breaking:** `MODEL_FAMILIES`, `MODEL_PAUSED_FAMILIES`,
  `MODEL_DEFAULT_FAMILY`, `MODEL_CATALOG_MODE`, `CHAT_TITLE_MODEL_FAMILY`,
  `SKILL_REVIEW_MODEL_FAMILY`, `PLAN_SPECIALIST_MODEL_FAMILY`,
  `GMAIL_HEARTBEAT_MODEL_FAMILY`, `PUBLIC_GUIDE_MODEL_FAMILY`,
  `TABLE_SEARCH_MODEL_FAMILY` and `RECOMMENDATION_MODEL_FAMILY` are removed.
  Startup fails while any is set, naming what replaces it in the catalog. The
  api and worker need at least one served model to start.
- **Breaking:** agent page reads use [Huntsman](https://github.com/TulipFarm/huntsman)
  and web search uses SearXNG, replacing Firecrawl. Set `HUNTSMAN_ENDPOINT`
  (and `HUNTSMAN_TOKEN` if your Huntsman requires one) for `web.fetch` and links
  shared in chat, and `SEARXNG_ENDPOINT` (and `SEARXNG_TOKEN` if a proxy in front
  of SearXNG requires one) for `web.search`; each is off while unset. `FIRECRAWL_ENDPOINT`, `FIRECRAWL_API_KEY` and `FIRECRAWL_API_KEY_FILE`
  are removed, and startup fails while any is set. The self-hosted stack runs
  both services under `COMPOSE_PROFILES=public-web`.
- Bundles, runs and receipts stored by earlier releases still verify, and an
  unchanged catalog keeps the earlier server bundle ids and price revision.

### Removed

- Bud's chat no longer shows **Let's set up something useful** or **Skip setup**.
  Bud's suggestions can start after your first message to Bud. Before, they
  waited until setup was finished or skipped.
- The earlier personal memory system: its workspace storage, its direct
  learning into members' memory, and undoing a forget from chat. Workspace
  migration 0100 drops its `tf_personal_memory` and `tf_keep_memory` tables.

### Fixed

- `tulipfarm web` in CLI 0.1.9 keeps the data of an earlier install when
  `~/.tulipfarm` was deleted or its `.env` was lost. It used to stop with
  `service "setup" didn't complete successfully`. Run `web` again to repair an
  install that stopped this way.
- A coding run no longer fails when the saved copy of its repository is gone from
  the execution backend. It starts from the normal template, and the copy is made
  again.
- Reading a large file no longer stops other chats. When memory runs out, Linux
  now stops the file reader instead of the worker, and the worker reads one file
  at a time.
- Files read at the same time now wait their turn. Before, a third file could
  fail in chat, or be marked unreadable in Knowledge, only because two others
  were being read.
- A chat reply that is interrupted while it works now picks up where it stopped
  and finishes by itself. Work it already saved is kept and not repeated. Before,
  it ended with an error and waited for you to press **Continue**. Replies in
  Slack still end with an error.
- A chat reply that is only a table or chart no longer shrinks to a thin strip.
- When Bud lists or counts every table, it now includes Tasks.
- Table and chart answers no longer fail over a small slip in how the model wrote
  them. Before, a reply could lose its table and show only a one-line summary, or
  briefly show the model's note to itself about fixing it.
- A long table answer shows **Writing the answer** until it is done. Before, the
  chat could look idle for several seconds.
- A message waiting its turn shows a small **Queued** note with **Cancel**, right
  under the message. Canceling it no longer says you stopped the reply.
- A failed reply no longer blocks a chat. A new message is answered right away,
  along with any messages that were stuck behind the failed reply, and the failed
  reply keeps a short reason. Before, new messages waited until you retried or
  canceled the failed reply.
- When several messages are waiting in a chat, each reply starts as soon as the
  one before it ends. Before, there could be a wait of up to 30 seconds between
  replies.
- Chat no longer ends with "I couldn't finish this request" when a correct reply
  names a table that the chat table lookup leaves out, such as Tasks. When a
  reply is rejected, Bud now gets the actual reason.
- Chats whose replies read many GitHub repositories load again instead of
  returning 503. A reply is hidden when its GitHub source was renamed or
  deleted, and the rest of the chat still loads. A step no longer shows as
  running when the chat page can't read the saved reply.
- Agents can be drafted in chat on a coding plan model. Saving the draft
  failed with `model-family-unavailable`.
- A task assigned to an agent that can't open the task's table no longer fails
  with `authority-revoked`. The agent answers from the task itself and says it
  can't open the table. This affected every task assigned to Bud that made it
  look at a table.
- An agent drafted from your own memory, chats or GitHub content now runs when
  you assign it a task on the board. Before, only tasks started from chat or
  the agent's page ran. This does not cover a task that is shared, or that
  another person or agent wrote, assigned, changed, commented on or added a file
  to. A task Bud creates, edits, comments on or adds a file to from a chat isn't
  covered either, even if you approved it. Neither is any task created, edited,
  commented on or given a file before this update; create it again on the board
  to use such an agent on it. If you share the task while the agent works, the agent
  stops using your private content and its reply is not posted to the shared
  task.
- You can open the result of your own run when the agent carries your memory
  and GitHub content. When a run can't be opened, the page no longer tells its
  owner that only the owner can view it.
- Creating a table no longer ends in `execution-timeout` in a workspace with
  many tables, agents, skills, files, projects and knowledge documents. Each
  step now checks access to all of them together instead of one at a time.
- When you ask Bud to change a table's fields and show you the change first,
  such as making a field unique, the card for that change or a question about
  the field now counts as the answer. The chat used to end by saying no review
  card could be prepared and no rows were changed. If the request also adds or
  changes rows, those rows still need their own card, and Bud says when they
  are not prepared yet.
- When you ask Bud to draft rows or records, such as "Draft three rows in
  Customers", it now makes a card in Auto mode too, and nothing is saved until
  you approve it. Asking for rows "for me to review", "for me to check" or "for
  me to approve" does the same. Auto mode did not count these as a request to
  wait, so Bud could add the rows directly or say it couldn't make a card.
- Agent runs started by a trigger or a workflow no longer show the internal
  prompt as their title. The Agent runs list, the run's page, recent items and
  the calendar show one title: the trigger's label, else the agent's name, or
  the workflow's name for a workflow step. This includes runs that already
  exist, and search finds runs by that title. A name the viewer cannot read is
  not shown. Workspace migration 0188 adds two indexes for this.
- When a table change finishes after Bud has replied, that reply now gets an
  update once every table change it started has ended. The update says whether
  they finished, partly finished, failed or did not finish, with a link to each
  finished table. If an attempt is interrupted, the reply says the change has
  not finished yet and points to its card.
  Before, the chat kept saying the table was still pending.
- The menu on a file's own page now has **Rename**, **Move** and **Move to
  trash** for people who can manage the file. After moving a file to Trash, you
  return to Files with a message and **Undo**. If it can't be moved, the page
  stays open and says why.
- Agent runs record what every task tool returns. A task an agent created,
  changed, commented on or read was saved or found, but the run showed the step
  as failed and the agent never saw the result.
- When a task change is not allowed, such as making a task its own subtask or
  setting its run state, chat and agent runs now say why and the run continues.
  Values a table field does not accept are explained in agent runs too.
- Erasing a chat 30 days after it was deleted now also removes the text of the
  Slack messages behind it, their edits, the replies posted for them, messages
  the chat sent to Slack, and its Slack follow-ups. A message another chat still
  uses keeps its text. The upgrade also cleans direct-message chats that were
  already erased.
- Erasing a deleted chat now also removes from Files what Bud made in it
  (documents, program outputs, browser downloads, code diffs, skill outputs and
  images) and the PDFs of its plans, unless someone renamed, moved, edited,
  shared or used them. Files of chats erased before this upgrade stay, and so do
  files that built-in skills made before it.
- Approving a table or saving an agent drafted in a chat no longer fails because
  Bud listed a folder, listed or read a file in Files, or used a file attached to
  that chat. Both are still refused when you lose access to the file or folder,
  or when it is moved to the trash or deleted, before the change is published.
  When a skill made the file, a table is also refused if you lose access to
  what the skill used before the table is applied. Workspace migration 0186
  updates the check.
- Tables made in a chat that used a project, a Google file or an MCP server's
  tool list are now applied. They were approved and then failed.
- Chats that use GitHub search results check access to all of them in one
  request instead of one request per result, so replies start sooner and reach
  GitHub's rate limit less often. Anything GitHub doesn't confirm is still
  checked individually.
- Bud can create a skill whose instructions show an example link with a
  placeholder address. The example no longer counts as a missing file. Links to
  files the skill doesn't contain still stop it.
- When the owner of a private task assigns it to someone through Bud, the table
  view or the API, that person now gets edit access and an Inbox notice. If
  someone else assigns it to a person who can't open it, the change is refused
  with a message that the owner must share the task first. Agent runs get the
  same refusal, even when the owner started them.
- A slow GitHub check no longer holds up a chat. Opening, saving or deciding a
  draft based on private GitHub content now checks GitHub before it locks the
  chat, so replies and other requests in the workspace don't wait for it.
- Bud's reply after handing a task to an agent no longer shows as hidden. It is
  hidden only when you can no longer use an app or source that the task used.
- Local and self-hosted Postgres no longer restarts and drops every connection
  when Docker kills a slow health check. Both Compose files now run Postgres
  under an init process and with room for more locks, because creating one
  workspace used almost all of the default. Run `docker compose up -d` to
  recreate the container; its data is kept.
- A person named as the assignee of a new private task now gets edit access and
  an Inbox notice however the task is created: by Bud, as a subtask, in the
  table view or through the API. Before, only the New task form did this. Other
  people still can't see the task, and a private chat behind it stays private.
- An agent or skill that Bud writes using your own memory or your own connected
  GitHub account can now be approved, turned on and used by you. Before, saving
  it worked but approval failed with "Resource not found". It runs only in chats
  and tasks you start yourself, and stops if you lose access to the GitHub
  content or delete the chat it was made in. Other members, Slack and automatic
  runs still can't use it.
- Handing a task to an agent from your own private chat no longer fails because the
  agent can't open a table whose name the chat only listed. Reading a table's
  rows, or a table Bud looked up in the chat, still needs the agent to have access.
- Bud is less likely to look at your GitHub account when you only ask for an agent
  or skill that will use GitHub later.
- An agent you saved from a chat that listed, read or attached Files now runs
  when you start it. Its runs stopped before the first step. A run is still
  refused when you lose access to one of those files or folders, when it is in
  the trash, or when another member starts it.
- Background tasks and agent runs save the files that a skill's script creates
  again. Before, the save failed and the step stopped with an error. When GitHub
  rejects an expired token during a task, the account is again marked for
  reconnection.
- Switching tabs while editing an agent no longer jumps back to the top of the
  page.
- In Knowledge, **Add from Files** and **Add note** stay open while your entries
  reload.
- When Bud stops before it finishes, the reply says in plain words which step
  failed and why, whether anything was saved, and what to do next, for example
  "I couldn't finish this request. Reading a workflow failed because of an
  error in TulipFarm. Nothing was changed. Please try again. If it fails again,
  contact TulipFarm support." It no longer tells people to check Tool activity.
  A denial for an Admin reaches the model as a TulipFarm error, so the
  completion check no longer rejects an honest reply about it.

- GitHub Knowledge no longer downloads new files when the workspace is at its
  document limit. Those files are recorded as `resource-limited` and are
  read once there is room. Before, every sync downloaded each one again, only
  for the document store to refuse it.
- GitHub Knowledge no longer downloads an oversized file on every sync. A file
  whose Markdown is over 1 MiB, or whose title is over 512 characters, is
  recorded as `too-large` and skipped until it changes. Before, each pass
  downloaded and rejected it again.
- Long Knowledge documents reach Keep again. Each call now sends at most 32
  chunks (128 KiB) instead of 256, so Keep finishes embedding them within the
  delivery timeout even while it indexes a large backfill. Before, such
  documents timed out on every retry and stayed out of Keep search.
- In a Slack thread, the member who saved a workflow or skill from a chat that
  used their personal memory can now read it, and their later turns in that
  thread keep working. Anyone else is still refused: the tool now returns a
  `private-to-author` result that says why instead of failing with a bare
  access error, and the refusal logs as `PersonalMemoryDenied`.
- A private chat reply that resumes, for example after the requester answers a
  question card, no longer fails every attempt with `access-denied` when its
  earlier steps used the requester's own personal memory. The MCP tool check
  now accepts the requester's own memory, as chat drafts do, and a refused MCP
  tool check at reply start leaves the reply without MCP tools instead of
  failing it (`chat.catalog-skipped`). A failed or paused `chat.tool` log line
  now names the tool, the kinds of the sources it ran with (`source.kinds`) and
  the error type.
- Busy workspaces no longer fail writes and background jobs with lock
  timeouts. Chat reply inventory reads, Slack dispatch polls and
  `/workspace-mcp` actions share the workspace authorization lock instead of
  taking it exclusively, writes queue fairly behind reads and retry a timed-out
  lock wait up to three times, and a scheduled job that loses a lock wait is
  recorded as `skipped` instead of an error. The API answers a request that
  Postgres rolled back for contention with 503 `temporarily-unavailable` and
  `Retry-After: 1`, and the web app sends it again automatically. A connection
  lost mid-transaction may have committed, so it stays a 500 and is not resent.
- A stopped agent task now records why it stopped. The task and its summary
  carry `failureReason` (`authority-revoked` when the agent or owner lost access
  to something the task needs, `internal` otherwise), the web app explains it,
  and `cloud_agent_task_transitions` gains a `failure_code` label on `failed`
  transitions. The `task_status_changed` error log and the task span carry the
  same code with the error type, origin and failing access check. This replaces
  the separate `task.access` `call_failed` log line.
- When the model picks a step a task can't take, such as a tool the task does
  not offer, the task no longer fails. The model is told why and tries again; after
  3 refused steps in a row the task pauses with the new pause reason `decision`.
  A model answer that arrives after the owner paused or reopened the task is
  now discarded instead of failing the task.
- Chats and background jobs no longer fail with a missing table or column
  (`42P01`) in the few minutes after a release while a workspace still waits
  for the release's workspace migrations. The API answers 503
  `workspace-updating` with `Retry-After: 5`, and background sweeps skip the
  workspace until it is updated. The web app retries reads for about 5
  minutes behind an "Updating your workspace" panel, and a message sent
  meanwhile shows "Sending when ready" and sends by itself once the update
  finishes. In an up-to-date workspace a missing table is still an error and
  logs `workspace.schema-missing`. CI runs chats and jobs against a workspace
  one migration behind (`pnpm run test:behind-workspace`).
- A reply from an Azure model no longer fails when Azure briefly answers a
  deployment it serves with a plain-text 404 (`route_not_found`). The call is
  now retried and may fall back like any other temporary outage. A deployment
  that does not exist (`DeploymentNotFound`) still fails at once.
- A chat reply may again say that a card from earlier in the chat is still
  waiting for approval. The card-claim check now counts the person's undecided
  cards in the chat on the server and only stops a reply that says it made a
  new card when none was made. When it does, the reply points to the card that
  is still waiting instead of saying nothing is waiting.
- A chat reply no longer says an approval or review card is ready, pending or
  about to appear unless a tool call in that reply made one. The server checks
  the reply against its own table and row results and sends it back to do the
  work or say plainly that no card exists; a reply that keeps claiming one ends
  with a plain account instead. Tool activity for a row write held for
  approval now names the rule, such as the 5-row limit, instead of a generic
  failure.

- Row changes in a table change review are now headed by the row's title, the
  way the table names it, instead of by the value being changed, such as
  "Update 5.000".
- Reverting a schema change now gives every row nobody has written since its
  own value from before the change, including text a conversion cleared, such
  as `1e3` or `abc` after a change to number, and decimals keep their original
  spelling, such as `100.50` rather than `100.500`. Up to 1,000 rows per revert
  get their own value; the rest keep their current value. Schema transforms
  gain a `rows` expression that gives listed rows their own value. In Schema
  history, a revert entry is now headed by the summary of the change it
  reversed instead of an execution ID.
- Chat writes rows directly only when the person named the table and the reply
  changes 5 rows or fewer. Larger writes, writes to a table nobody named, and
  row changes in a reply that prepares a table change now need approval on a
  chat card. Rows meant for a table that isn't ready yet no longer land in a
  similarly named one, and values that block a field conversion are reported
  for the person to fix instead of being worked around with new rows.
- A chat request to add more than 5 rows, or rows for a table nobody named,
  now shows one approval card for the whole batch, with every row listed, and
  nothing is written until it is approved. Before, the batch failed with no
  card, and a model could then add the rows one at a time. While a row card for
  a table waits, chat can't write to that table or open another card for it,
  and adding rows one by one in a reply is refused after the first, so splitting
  a large request no longer gets past the limit. A reply held behind a waiting
  card says so and links to that card. When a reply has already added up to 5
  rows and then asks for more, the added rows stay and the card lists them
  separately from the rows it holds.
- The blocked schema change report in chat now wraps each row's problem and
  fix text inside the card instead of running past its edge, and on narrow
  screens shows each invalid row as a stacked card of row, field, value and
  problem.
- A blocked table schema change now lists each invalid row by its name, with
  the field, the value that failed and a link that opens the row. Error codes
  read in plain words with how to fix the value, for example that `1e3` is in
  exponent notation and numbers must be plain decimals. Before, the report
  showed only row IDs, field IDs and error codes.
- The Upcoming meetings card no longer asks Google for calendar events when the
  connected Google account hasn't granted Calendar access. Before, every page
  load, window return and minute-long refresh sent a request that failed.
- A dropped connection while the app sits idle no longer replaces it with
  "Could not open TulipFarm". The session check retries twice and keeps the
  last signed-in session unless the API answers 401. A workspace refresh that
  can't reach the API keeps the loaded page on screen with a "Reconnecting"
  banner, which retries every 30 seconds, when the window returns, and when
  the browser comes back online.
- A brief database slowdown, such as a lock or connection timeout, no longer
  fails a running reply as access denied. The worker keeps the reply and
  retries its lease renewal, and logs each failed renewal. If renewal still
  fails when the lease would expire, the reply fails as a retryable error.
- Rejected tool requests in a reply are logged with the reason, tool and
  attempt, so a reply that ends after three rejections can be diagnosed.
- A chat whose first reply fails for good now gets a generated title instead
  of keeping the start of the first message.
- Advancing a plan, reading a saved task's result and opening a plan no longer
  call GitHub while holding workspace database locks. They check each GitHub
  source once with no lock held, including GitHub task batches, then confirm it
  in the database. An expired GitHub sign-in is renewed once, outside the
  checking transaction, so the renewal is kept. A plan whose sources needed
  many provider checks could previously hold locks for seconds and exhaust the
  workspace's database connections. Revoked access still denies.
- A plan with no running work, for example one whose tasks are all blocked, is
  no longer advanced every minute. Recovery wakes it when the plan or its owner
  turns change, and otherwise backs off from a minute to an hour.
- A saved agent's task whose GitHub sources can't be checked is reread after a
  growing wait, from 30 seconds up to 30 minutes, instead of every 30 seconds.
  After an hour the plan pauses with a "Needs attention" notice; resuming
  checks again. Source checks in one step share a 10-second budget and stop
  after the first unavailable source, so many slow sources can't add up their
  timeouts. A GitHub sign-in renewal starts only while that budget lasts; once
  started it runs to completion and keeps its new token, even if it outlasts
  the budget. Plans need the `plan_source_checks` workspace storage migration.
  Until a workspace has it, its chats list no plans and plan recovery skips it.
- A plan whose sources GitHub can't check right now, for example when rate
  limited, now returns 503 `plan-source-unavailable` with a retry, instead of
  "Plan unavailable". The plan card keeps Stop and Pause when the plan's
  details can't be loaded or refreshed, and uses the latest listed plan version
  for them.
- New chats use the configured default model; the default model setting was
  previously ignored for them.
- A reply on a model that can't serve it, for example a deployment that
  doesn't exist, a rejected key or no quota, now fails at once instead of
  retrying for over a minute. Busy or unavailable providers still retry.
- Model call failures record a bounded `error.code` (`auth`, `not_found`,
  `rate_limited`, `quota_exceeded`, `bad_request`, `content_filtered`,
  `context_too_long`, `timeout`, `network`, `server_error`, `unknown`, ...) on
  spans, gen_ai metrics and logs, with the HTTP status, provider error code and
  a truncated, sanitised provider message instead of a generic `Error`.
- A context-overflow or output-limit model failure also fails the reply at
  once. Every failed model reply shows short in-chat copy for its class and a
  Retry action, and a reply waiting to retry says so instead of a silent
  spinner. A call the provider refused before generating anything is not
  charged.
- A chat reply that stops after tool calls no longer posts a canned list of
  raw tool statuses. The turn fails with the cause of the failed attempt
  (`database-conflict`, `model-timeout`, `reply-interrupted` and so on), the
  chat shows that cause in plain words, and **Continue** resumes the reply from
  its completed tool receipts without running them again.
- Web and knowledge tool rows that succeeded no longer reload as "failed" or
  "Knowledge source unavailable" when their reply context held personal memory
  or an earlier answer of unknown provenance. Such markers now only conceal a
  row's URLs, query and passages; a revoked retained source still conceals it.
- A long chat reply no longer fails with `conversation-context-overflow` once
  its tool results grow. Context fit is now estimated in tokens (the previous
  round's reported prompt tokens plus a quarter of the bytes added since, or a
  quarter of the request bytes) instead of treating request bytes as tokens;
  bytes only size credit holds. Before every model round, a reply at the
  compaction trigger (default 70% of the model's window) summarises its older
  tool results with the compaction model, keeps the latest round verbatim,
  unloads searched tools idle for two rounds, and continues. Without a summary
  it leaves stubs. Each tool result is cut to 10% of the window, and the model
  rereads any stored full result by call ID with `tool_result_read`. Each
  compaction records `cloud_chat_context_compactions` and a
  `chat.context-compaction` log with counts only.
- A chat reply no longer stops because of its context size:
  - When a provider rejects a round as too long (OpenAI, xAI and Azure
    `context_length_exceeded` or "maximum context/prompt length", Anthropic
    "prompt is too long" or `request_too_large`, Google `INVALID_ARGUMENT`
    token limits, or a context-window stop reason), the reply counts that
    request as at least the window, stubs or summarises every tool result but
    the latest round, unloads tools that round did not use, stubs the latest
    round on the second try, and sends the same step again, at most twice.
    The rejected call settles as refused and is not charged. Only then does
    the turn end with the `context-limit` cause.
  - Before a reply, a request that does not fit the window is compacted once
    even when automatic compaction is off or paused by the circuit breaker.
    If no summary makes it fit, the oldest messages, except the current
    message and the latest completed exchange, are left out behind a note
    listing their IDs for `conversation.messages.read`. Turns no longer fail
    with `compaction-paused`, `compaction-failed` or `context-limit` before
    the reply starts.
  - The completion check's evidence is trimmed to fit its model's window:
    older tool outputs are cut to previews, then the oldest entries are
    dropped, always keeping the latest request and the candidate reply.
  - Slack and external-context replies receive the workspace compaction
    policy and summarise older tool results with the compaction models. The
    summariser reads only that reply's own tool outputs, passes the same
    source check as each model request, and its notes are never stored.
- Streamed model replies read token usage from any chunk, including a final
  usage-only chunk, and accept null usage details, DeepSeek cache fields and a
  missing `total_tokens`. Credits settle on that usage and
  `gen_ai_client_tokens` is recorded instead of charging the full reservation.
  Calls whose usage is still unknown are counted as `gen_ai_model_usage`
  `model_usage="unknown"` and logged with the usage field shape.

### Added

- Admins of a workspace with only one member see an **Invite members** button
  at the top right of the workspace header. It opens the invite dialog; closing
  it with × hides it for good in that browser.
- Model catalog entries take optional `speed` (output tokens per second) and
  `quality` (a benchmark score), and the model picker shows them as speed and
  quality meters. The shipped catalog fills them from Artificial Analysis.
- A model catalog entry can set `"featureFlag"` to a workspace-scoped feature
  flag. Where the flag is off, the model is hidden from the model picker and
  workspace model settings, and chats and agents on it are refused like a model
  the workspace turned off. New flags `openai-models`
  (`FEATURE_FLAG_OPENAI_MODELS`) and `anthropic-models`
  (`FEATURE_FLAG_ANTHROPIC_MODELS`) gate such models; both are on in
  development and off in production unless enabled.
- An image model catalog entry can set `"featureFlag"` too. Where the flag is
  off, the image model is hidden from workspace image settings and generates
  no image; a flagged default image model leaves those workspaces without
  image generation. New flag `openai-image-models`
  (`FEATURE_FLAG_OPENAI_IMAGE_MODELS`) gates GPT Image models on the OpenAI
  API; it is on in development and off in production unless enabled.
- The model catalog role `fallback` (off unless a model has it) retries a chat
  model call once on that model when the chat model fails before any output
  with a failure a different model can fix. The reply notes and bills the model
  that answered.
- `MODEL_PAUSED_FAMILIES` pauses model families for new work. A paused family
  stays in the catalog as "temporarily unavailable" (`model-family-paused`) and
  cannot be chosen for new chats, new agents or fallback targets. Existing
  agents and chats move to the workspace's fallback rule target when one is
  set, and otherwise keep using it.
- The `workspace.created` hook event carries `workspaceName`, the workspace's
  display name.
- Leaf workspace packages: typescript-config, build-info, config, keyring,
  content-budget, access, observability, provider-mcp, slack-presentation,
  workflow-snippets, files, workspace-storage, integrations.
- Domain workspace packages: knowledge, conversations, tables, google-workspace,
  atlassian, github, slack, workflows, workspace-mcp, workspace-mcp-transport,
  recommendations, email, agents, workspaces.
- Web app (`apps/web`): the workspace app on `@tulipfarm/sprout` components with
  cloud's look, a web override registry (`analytics`, `credits`, `usage`) loaded
  from `VITE_TULIPFARM_WEB_EXTENSIONS` at build time, browser feature flags from
  the new authenticated `GET /v1/feature-flags` route, Turnstile shown only when
  the API has a site key, and the self-host Compose `web` service served by Caddy.
- Web app UI comes entirely from `@tulipfarm/sprout`: the shadcn
  `src/components/ui` copy and its unused dependencies are removed. The API
  origin defaults to the page's own origin in production, and the support email
  (`VITE_SUPPORT_EMAIL`) and agent avatar service (`VITE_AGENT_AVATAR_URL`) are
  optional build settings, with no hosted tulipfarm.ai defaults.
- Backend apps: api, worker, database (migrations, setup, operator CLIs),
  dev-seed, snippet-broker; self-host Docker Compose stack; local Temporal admin
  image.
- Repository tooling: `pnpm check` / `pnpm check:full` runner, tooling tests,
  documentation link check, and local verification scripts.
- GitHub Actions: CI (lint, typecheck, test) on GitHub-hosted runners, and a
  GHCR container image workflow that stays disabled until release.
- `@tulipfarm/extensions`: typed server slots with no-op defaults (credit gate,
  usage sinks, analytics, error reporters, flag provider, lifecycle hooks,
  extension migrations), a web override registry, and `TULIPFARM_EXTENSIONS`
  loading in the api and workers.
- Feature flags: one registry of typed flags resolved by extension provider,
  then environment variable, then default.
- Error reporting for failed background jobs and api/worker startup and
  shutdown failures, plus a no-op web analytics interface.
- Lifecycle hook events (`workspace.created`, `member.invited`,
  `task.completed`, `usage.recorded`) emitted after commit.
- Credits seam: agents, chat, conversations, knowledge embeddings, table
  search, authoring and worker activities meter usage in the workspace and fund
  it through the extension credit gate, so credits are unlimited unless a
  billing extension registers a gate. Settled model usage, with token counts,
  goes to usage sinks. A gate may provision per-workspace state when a
  workspace is provisioned (`provision`) and report the balance shown by the
  credit summary (`balance`).
- Fresh migration baselines: `apps/database/migrations/0001_baseline.sql` and
  `packages/workspace-storage/common/0001_baseline.sql` replace the earlier
  migration chains, without the hosted credit-adjustment, QA, and
  `tf_credit_account` tables. `apps/database` migrate runs each extension's
  migrations after core in the extension's schema with its own ledger.
- Credit pricing seam: the `creditPricing` extension slot converts provider
  cost to credits. The default is one credit per $0.01 of provider cost with no
  markup or rounding; the model catalog keeps provider cost only.
- Model defaults work with only `ANTHROPIC_API_KEY`: chat, agent-instruction
  improvement and skill review default to Claude Sonnet (`MODEL_DEFAULT_FAMILY`,
  `SKILL_REVIEW_MODEL_FAMILY`), and Azure Foundry needs an explicit
  `AZURE_FOUNDRY_ENDPOINT`.
- Operator model catalog: `MODEL_CATALOG_FILE` (or inline `MODEL_CATALOG`) adds
  or overrides model families and models over the shipped catalog, or replaces
  it with `MODEL_CATALOG_MODE=replace`. An invalid entry stops the api and
  worker at startup with the entry named. Mapping and price revisions come from
  a content hash, and the shipped catalog keeps its published revisions. Family
  ids follow the workspace table pattern `^[a-z][a-z0-9-]{0,99}$`.
- Custom model endpoints: `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`,
  `XAI_BASE_URL` and `GEMINI_BASE_URL` point a provider at a gateway or regional
  endpoint, and an `openai-compatible` catalog model declares its own `endpoint`
  and `credentialEnv` (vLLM, Ollama, OpenRouter). Hosts other than the built-in
  provider APIs must be listed in `MODEL_ENDPOINT_HOSTS`; endpoints use https
  (http only for localhost outside production) and never carry credentials.
- Self-host Compose runs Temporal under the `temporal` profile, on by default
  through `COMPOSE_PROFILES=temporal` in `.env.example`. Without it, set
  `TEMPORAL_ADDRESS` (and `TEMPORAL_NAMESPACE`, `TEMPORAL_UI_URL`) to use your
  own Temporal. An empty `TEMPORAL_UI_URL` skips the health check's UI probe.
- Public web retrieval is optional: `PUBLIC_WEB_ENDPOINT` takes any keyless
  Firecrawl-compatible API and is off when unset. Self-host Compose passes it
  to the api and worker, and `pnpm dev:setup` no longer writes a default. The
  Firecrawl stack and `pnpm infra:web:*` scripts are no longer in this
  repository.
- Model capabilities: catalog families may set `capabilities` (`api`,
  `toolChoice`, `reasoningOffForTools`, `reasoningTokensInOutput`, `streaming`,
  `responseModelAliases`) over provider defaults, and inference routes accept
  the same `capabilities`. Inference no longer branches on model IDs, so a
  custom deployment named `grok-*` only counts reasoning tokens as output when
  its capabilities say so.
- Chat, chat titles, compaction, skill review, the plan specialist and the Gmail
  heartbeat resolve their model and price through the same model environment as
  tasks and the catalog, so `MODEL_FAMILIES` and `MODEL_CATALOG` apply to them.
  A chat model, `SKILL_REVIEW_MODEL_FAMILY`, `PLAN_SPECIALIST_MODEL_FAMILY` or
  `GMAIL_HEARTBEAT_MODEL_FAMILY` outside `MODEL_FAMILIES` is rejected; a
  `CHAT_TITLE_MODEL_FAMILY` outside it falls back to the chat model.
- Operator pricing: an operator catalog model entry with a shipped id sets
  contract prices for metered cost, and a catalog family with
  `"pricing": "unmetered"` runs models without rates at zero cost while still
  recording tokens. The workspace model catalog returns `null` credit rates for
  unmetered families, and the web shows "Not priced". A model without rates
  outside an unmetered family fails catalog validation.
- Model configuration continuity: the api and worker record their model bundle
  in `model_lifecycle.bundles` at startup (migration `0002_model_bundles.sql`),
  and a task started before a model catalog or family change finishes after a
  restart and is charged at the rates it started with. Bundle ids are now the
  full SHA-256 of the bundle content, and a stored bundle is used only when its
  content still hashes to its id.
- Five default model providers: Anthropic, OpenAI (`OPENAI_API_KEY`), xAI
  (`XAI_API_KEY`), Google Gemini (`GEMINI_API_KEY`, now selectable, with
  streamed chat) and Azure Foundry. OpenAI and xAI use the OpenAI wire on
  api.openai.com and api.x.ai, and the shipped catalog lists direct OpenAI and
  xAI entries for the GPT and Grok families. A family runs on its catalog
  provider when that credential is set, otherwise on another provider with a
  credential. Without `MODEL_FAMILIES`, every family a configured key serves is
  enabled. The shipped catalog revisions are now `families-2026-10-19.1` and
  `prices-2026-10-19.1`.
- Model roles: catalog families declare `roles` (`default-chat`, `title`,
  `compaction`, `review`, `plan`, `heartbeat`, `public-guide`). New chats, the
  web model picker, chat titles, compaction, skill review, the plan specialist,
  the Gmail heartbeat and the public guide default to the first enabled family
  with the role, so a catalog without the shipped Claude or GPT families still
  works. The role settings still override, the new `PUBLIC_GUIDE_MODEL_FAMILY`
  picks the guide's family, and the api and worker warn at startup when no
  enabled family has a role. The guide is priced from the effective catalog.
- `AUTH_METHODS` chooses the sign-in methods: `password`, `magic-link`, `google`.
  Unset, email links follow the email transport and Google follows its client ID
  and secret; a listed method without credentials logs a warning and stays off.
  The login and sign-up pages show only the methods the API reports, and say so
  when none is configured. Email and password sign-in is off unless listed. People change it under Account, and **Forgot password?**
  emails a one-hour reset link when an email transport is configured. Without
  one, `pnpm auth:reset-password <email>` prints the link for an administrator.
  Password attempts are limited per client and per address, and Turnstile
  applies when configured. `GET /v1/auth/options` reports the methods to the
  login page, and migration `0003` lets email deliveries carry password reset emails.
- OpenTelemetry export to any OTLP/HTTP backend (your own Collector, Grafana
  Cloud, Honeycomb, New Relic, SigNoz, Jaeger, a Datadog Agent): any `https`
  endpoint, `http` for local and private hosts, optional `Authorization`,
  `CLOUD_TELEMETRY_OTLP_HEADERS`, per-signal endpoints and switches, and a
  sample ratio from 0 to 1. The self-host stack passes the settings through.
  The export target label is now `otlp` instead of `grafana`; existing Grafana
  Cloud settings keep working. See self-host/README.md#telemetry.
- The model catalog response gives each family's `vendor`. The web app brands
  models from the catalog's vendor and name, so operator catalog families show
  their own name and a neutral logo for vendors without one, and an empty
  catalog shows "No models configured" with a link to the model setup guide.
- Self-hosted model guide at https://tulipfarm.ai/docs/self-hosting/models/:
  the five providers and their credentials, a full operator catalog example,
  capabilities, roles, custom and `openai-compatible` endpoints with
  `MODEL_ENDPOINT_HOSTS`, operator prices and credits, embeddings, and what
  happens to running work after a catalog change. `self-host/.env.example`,
  setting descriptions and package READMEs link to the published docs instead
  of missing repository files.
- Web app on `@tulipfarm/sprout` 0.4.0. Table Board and List layouts use
  Sprout's `Board` and `RecordList`. Board columns still load and retry on
  their own, and clicking a card or list row opens it. The Table, Board and List
  switch is a `ViewSwitcher` tab bar. The Soul repository browser uses
  `FileExplorer`, which searches file names and text as you type. Tiptap
  packages move to 3.32.0 to match Sprout.

### Changed

- Cloudflare Turnstile verification runs in the background. The widget appears
  only when Cloudflare needs the person to interact, or when verification fails.
- Web app (`apps/web`) moves to `@tulipfarm/sprout` v0.7.0. The chat model
  picker is Sprout's `ModelSelector`, with vendor logos, a relative cost meter
  and searchable models. Integration names typed in a message show as chips
  that say whether the app is connected and link to its setup. Task status
  badges show Sprout's `Status` indicator, and chat plans draw their steps as a
  `TaskTree`.
- Bud's animated chat expressions are off by default behind the new
  `bud-avatar` feature flag (`FEATURE_FLAG_BUD_AVATAR`). Without it the model
  is not offered the `bud_state` tool or told to set expressions, so a greeting
  no longer spends extra model rounds on the avatar, and the chat shows Bud as
  a still, idle pose. Set the flag to `true` to restore the animated avatar.
- The chat's reply status shows what the reply is doing. The worker adds an
  optional `status` (`thinking`, `tool`, `finishing` or `done`), the work
  tool's display name, `toolRounds` and `seq` to the `progress` stream event.
  The label reads "Thinking", "Using Knowledge…", "Planning next step · Step 2"
  or "Finishing up". Steps count only finished work tools, never `bud_state`,
  format corrections or the completion check. The spinner ends once the
  checked answer is on screen, even while the chat title is still being
  written. Events without a `status` keep the round-based labels.

### Removed

- Bud's 3D face, its animated expressions and three.js. Bud now shows a
  monster avatar like the other agents. The `bud-avatar` feature flag
  (`FEATURE_FLAG_BUD_AVATAR`), the model's `bud_state` tool and the chat
  stream's `avatar` event are gone. The face loaded a 145 KB script and kept
  drawing frames while idle.
- `AUTH_EMAIL_PASSWORD`. Set `AUTH_METHODS=password` (with any other methods)
  instead; the api refuses to start while the old variable is set.
- The unused `AGENT_MODEL_ENDPOINT`, `AGENT_MODEL_DEPLOYMENT`, `AGENT_MODEL_AUTH`,
  `AGENT_MODEL_API_KEY` and `OPENAI_CUSTOM_HEADERS` settings and the uncalled
  Azure SDK agent model that read them; configure models through the model
  catalog instead.
- The unused `model_lifecycle` tables (`identities`, `evidence`, `notices`,
  `activations`, `head`, `commands`, `cutoffs`, `notice_deliveries`) and the
  `notice_events` view; only `bundles` remains.
