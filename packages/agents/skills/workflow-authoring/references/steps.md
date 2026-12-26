# Workflow steps

`steps` holds 1 to 32 steps with unique ids matching `^[a-z][a-z0-9_]{0,47}$`.

## Values

A value is `{"kind":"literal","value"}`, `{"kind":"input","path":[]}`, or `{"kind":"step","step":earlier step id,"path":[]}`.

## Basic steps

- `{"id","kind":"human","prompt":text or template,"timeoutSeconds":60 to 2592000}` asks a person to approve, decline, or comment. Declining outputs `"approved":false` and ends the run as declined, so no later step runs. For "ask me first, then do it", put the action after this step and add no condition. To do something else on a decline, add a later `condition` that reads the step's `["approved"]` and list those steps in `otherwise`.
- `{"id","kind":"delay","seconds"}`
- `{"id","kind":"wait-until","at":value holding an ISO datetime}`
- `{"id","kind":"transform","fields":{name:value}}`
- `{"id","kind":"code","language":"javascript", "typescript", "python" or "bash","source","input":value,"machine"?:{"cpuMillis","memoryMiB"}}`

JavaScript, TypeScript and Python `source` is a function body: it reads `input` and its `return` value, which must be JSON, is the step output. Bash `source` reads the input JSON from `$INPUT`; its printed output is the step output, parsed as JSON when it is valid JSON. Each step runs in a fresh isolated machine for at most 20 seconds, with public network access and no secrets.

A code step runs with 1 vCPU and 1 GiB of memory (`"machine":{"cpuMillis":1000,"memoryMiB":1024}`). Omit `machine` for ordinary work such as HTTP requests, parsing and reshaping JSON. Read the source you wrote before saving it: raise only the part it needs, for example `memoryMiB` when it loads large files, large datasets or a headless browser, and `cpuMillis` when it does heavy parallel computation. `cpuMillis` is 1000, 2000, 4000 or 8000; `memoryMiB` is 1024, 2048, 4096, 8192 or 16384. Do not go above 4000 or 4096 unless the person asks, because the host may not have room for a larger machine. Tell the person when you raise a size and why.

Code steps need a configured execution backend. A human step asks for input; it does not approve a provider action.

## Agent step

`{"id","kind":"agent","agentId","prompt":value,"limits"?:{"toolCalls","activeMilliseconds"}}` starts a task for an existing saved agent and waits for its result. The prompt must resolve to a nonempty string of at most 8000 characters; values cannot be joined into it without a code step. When the agent only needs the trigger's data, use the agent's own trigger instead. Its output is `{"taskId","result":text}`.

Use `agents.list` and `agents.read` to inspect a saved agent before selecting its exact ID. The person starting the run, or the person who turned on an unattended run, and the workflow history audience must have permission to invoke it. The agent still needs its own active configuration, scope, tools, integrations, and credits. A workflow or skill grants none of these.

Limits default to 200 tool calls and 7200000 active milliseconds. Their allowed ranges are 1 to 20000 tool calls and 1000 to 86400000 active milliseconds.

An agent step is not a native provider action. It can use only the agent's permitted tools and their provider approval rules. Do not promise unattended Slack messages just because an agent has a Slack tool. If no eligible agent exists, explain what must be set up; do not invent an agent ID or send a one-off message instead.

## Coding step

Optional `completion` defaults to `open`. With `pullRequest: true`, use `ready` to wait for successful checks, independent approval of the current commit and a clean merge state, or `merge` to require verified merge evidence. The workflow saves the pull request and waits up to seven days without a sandbox. Neither setting grants permission to repair or merge. If someone needs to fix or merge the change, the step stops with `coding-human-intervention-required`. Successful readback adds `shipping.status`, `shipping.headSha` and, for a merge, `shipping.mergeSha`.

`{"id","kind":"coding","agent":"claude-code", "codex" or "copilot","model"?:model ID,"repository":value,"prompt":value,"context"?:value,"triggerContext"?:boolean,"branch"?:value,"pullRequest"?:boolean,"title"?:value,"githubAccount"?:login,"githubSecret"?:id,"planConnectionId"?:id,"machine"?:{"cpuMillis","memoryMiB"}}` runs a vendor coding agent on a GitHub repository in a fresh sandbox and waits up to 45 minutes. `model` is an optional model ID passed to the coding agent CLI via `--model` (omitted to use the CLI default). `repository` must resolve to `owner/name`, such as a GitHub trigger's `repository`. `prompt` must resolve to nonempty text; the agent sees nothing else from the run except `context`, or the trigger's payload with `triggerContext`. `branch` is the branch to start from, the default branch when absent. `pullRequest` defaults to true: the change is pushed to a new branch and a pull request is opened into the starting branch, titled with `title` or the prompt's first line.

Its output is `{"status":"changed" or "unchanged","agent","repository","base","message","files","diffTruncated","branch","pullRequest":{"number","url"} or null}`.

The run uses a plan for that agent and a GitHub account of the person who started the run or who turned on an unattended run, among those they turned on for coding. `planConnectionId` names the plan account to try first; their other plan accounts on for coding, then plans shared with them, are used when it is off, unavailable or out of usage. `githubAccount` is a literal GitHub login, such as `octocat`, naming one of that person's own connected accounts; it is not a mapped value. `githubSecret` is an optional saved secret ID or secret reference (allowed for `github.com` and `api.github.com`, for example a classic PAT with `public_repo` scope collected via `skills.read(browser-setup)` and `secrets.request`) used instead of `githubAccount` when forking and opening pull requests on third-party public repositories where the GitHub App is not installed. A named account that is on for coding is the only one used: when it cannot reach the repository, or cannot push when `pullRequest` is true, the run fails rather than using another account. Without it, or when it is off for coding, the run uses their first account on for coding that can push to the repository. Set `githubAccount`, `githubSecret` or `planConnectionId` only when the person names or provides them; they are set from the step's account pickers or a returned secret reference, not invented. Without a plan or a suitable account, the run fails with `coding-plan-required` or `coding-github-account-required`. `machine` takes the same values as a code step. Omit it to use the workspace's Coding size in Sandbox settings, which starts at 2 vCPU and 4 GiB; set a part only when the person asks for a size or the repository's build or tests are known to need more or less.

Coding steps are offered only when the workspace can run them; do not invent another way to change code.

## HTTP step

`{"id","kind":"http","method":"GET", "POST", "PUT", "PATCH" or "DELETE","url":HTTPS URL,"headers"?:{header:value},"body"?:value,"credential"?:{"integrationId","header"?:header name}}` makes a request and outputs `{"status","headers","body"}`.

The URL is fixed, not a mapped value. Header values must resolve to strings. Header names must be lowercase; `authorization`, `cookie`, `proxy-authorization`, `host`, and `content-length` are forbidden. GET and DELETE cannot have a body. Other bodies are JSON-encoded.

Credentials refer to an existing workflow-provider integration, not an ordinary chat integration. The credential header defaults to `x-api-key`. Do not put secrets in the URL, headers, body, or workflow definition, invent integration IDs, or use HTTP to bypass provider permissions or approvals.

An HTTP response is not proof of provider success: the step records its status and body without interpreting provider errors. An idempotency header does not guarantee the remote service deduplicates a repeated request. HTTP is not a native Slack send step.

## Decision text

The person deciding sees only the `prompt`, so show what they are deciding on. When the run has input or earlier results that matter, such as a customer, an amount or a draft reply, use a template instead of fixed text:

`{"id":"approve","kind":"human","prompt":{"kind":"template","template":"Approve a {{amount}} refund for {{customer}}?\n\nReply to send:\n{{reply}}","values":{"amount":{"kind":"input","path":["amount"]},"customer":{"kind":"input","path":["customer"]},"reply":{"kind":"step","step":"draft","path":["result"]}}},"timeoutSeconds":86400}`

Values follow the template rules under Slack message, with two differences: a missing, null or empty value shows as `(missing)` and does not fail the run, and lists and objects show as JSON. Name single fields rather than a whole object. Values are fixed when the step starts waiting. Use fixed text only when nothing in the run helps the decision.

## Slack message

`{"id","kind":"slack-message","destinationId","text":value or template,"sender"?:"app" or "user"}`

`{"id":"notify","kind":"slack-message","destinationId":"existing destination UUID","text":{"kind":"input","path":["values","field UUID","value"]}}`

A template is `{"kind":"template","template":text,"values":{name:value}}`. Each run
replaces every `{{name}}` in `template` with its value, which must resolve to text,
a number, a boolean or null (shown as nothing). Map 1 to 16 values, each used at
least once, with names matching `^[a-z][a-z0-9_]{0,47}$`. The filled text must be 1 to
4,000 characters. Values follow the same source rules as any message text.

### Message wording

A notification is read by people in a busy channel, so draft it rather than
restating the trigger. Unless the person gave the exact wording, write two to four
options in different styles, such as a short upbeat one with an emoji, a concise
plain one, and a fuller one with links and details. Use the run's data through a
template: who did it, what changed, a link to it, and a useful count or state.
Write each option fresh for this workflow and its audience; do not reuse fixed
example text.

Ask with `present.choice`, and make each choice label the preview itself: the
message as the channel would read it, filled with realistic sample values, under
256 characters. Offer at most four choices, recommended first. Say in the prompt
that the values are samples. Do not also list the previews in prose, and do not
combine the wording with another question such as the sender; ask that separately
afterwards. Draft only the chosen option. Keep the message to one to three lines.

The text is rendered as standard Markdown: `**bold**`, `_italic_`, `[label](url)`
and line breaks. Write emoji as Unicode characters, at most two, and keep them
relevant to the event. Never add `@channel`, `@here` or mentions the person did not
ask for. A value from outside data, such as an issue title, is posted as written;
keep it out of link URLs unless it is a URL field such as `url` or `senderUrl`.

Resolve the destination with `slack.resolve`; never guess or use a raw
Slack channel ID as `destinationId`. Map a text value (1–4,000 characters), not an
entire row or typed value object. A Tickets row-created trigger can read its title
from `values / <title field UUID> / value`.

Before drafting a Slack step, ask the user whether it should post as the
TulipFarm app (`"sender":"app"`) or as the personal
Slack account of the requester, or of the person who turned the workflow on (`"sender":"user"`). Do not choose for them. The app must already
be a member of the channel. Omitting `sender` posts from the personal account.
Chat sends outside a workflow always use the person's own account.

Each run posts its message to the channel straight away, without a separate
approval. Lost access to the destination or its sources stops the action. Run
history shows the exact message and its delivery status.
Only a confirmed send completes the step, with `actionId`, `status:"sent"` and
`sentMessageTs` (the outbound message timestamp).
An unknown delivery is terminal: inspect Slack before making a new request.
This step sends one message; it does not grant recurring send permission.
Message text can come from code, HTTP or agent output, for example a report a
code step builds from fetched data. Text from an agent step, directly or through
a transform, code or HTTP step, is sent only when the chat that drafted the
workflow used public sources alone.

## Table steps

- `{"id","kind":"find-rows","tableId","filters":[{"fieldId","op":"eq", "ne", "lt", "lte", "gt" or "gte","value":value} or {"fieldId","op":"is-null" or "not-null"}],"limit":1 or more}` outputs `{"tableId","rows":[{"recordId","token","values"}],"more"}` and filters only text, number, yes or no, date and timestamp fields.
- `{"id","kind":"create-row","tableId","fields":{fieldId:value}}` adds a row.
- `{"id","kind":"update-row","tableId","row":value,"fields":{fieldId:value}}` changes the mapped fields of the row named by row, which must resolve to an object with `"recordId"` and `"token"`, such as a found row, a create-row or update-row output, or a record run's input.

create-row and update-row output `{"operation","tableId","recordId","token","fieldIds"}`.

Get table and field IDs from `tables.definitions`; field IDs are lowercase. A mapped value may be a typed value copied from a found row, or plain JSON: a string for text, date, timestamp or an option ID or label, a number or decimal string for numbers, true or false, a record ID for a relationship, an array for several options, or null. File fields cannot be written or read.

Table steps act with the table permissions of the person who starts the run, or of the person who turned the workflow on for scheduled, record, row and webhook runs. That person needs read and create or update permission, and everyone who sees run history needs read permission.

An update with a token older than the row fails instead of overwriting a newer change.

## Decide step

`{"id","kind":"decide","input":value,"questions":{name:{"type":"choice","question","criteria":{choice:description}} or {"type":"noul","question","criteria"}},"minConfidence"?:0 to 1,"onUncertain"?:"continue" or "fail"}` answers 1 to 16 named questions about the input in one model pass and outputs `{"answers":{name:{"choice","noul","confidence","uncertain"}},"fallbackUsed"}`.

- A `choice` question picks one of 2 to 12 named choices; its answer is in `choice`.
- A `noul` question is a yes or no question; `noul` holds the chance of yes, from 0 to 1.
- An answer whose confidence is below `minConfidence` (default 0.7) is marked `uncertain`.
- With `"onUncertain":"fail"`, any uncertain answer or a used fallback fails the run; the default `"continue"` keeps going.
- Pair it with a condition step to branch on an answer.

## Condition step

`{"id","kind":"condition","when":{"left":value,"op":"eq", "ne", "lt", "lte", "gt" or "gte","right":value} or {"left":value,"op":"is-empty" or "not-empty"},"ifMet":[later step id],"otherwise":[later step id]}` checks a comparison and outputs `{"matched","ran","skipped"}`.

- A step listed in `ifMet` runs only when the comparison holds.
- A step listed in `otherwise` runs only when it does not.
- Unlisted steps always run. A skipped step leaves no output.
- List at least one step, and each step in at most one branch.
- A step may read only the outputs of steps that run whenever it runs.

How values compare:

- Typed table values such as `{"kind":"numeric","value":"12"}` are compared by the value inside, and a missing value counts as empty.
- Only typed table numeric values and JSON numbers compare by value; decimal strings outside typed numeric values compare as text.
- JSON exponent numbers compare by value after their exponent is expanded.
- ISO dates or times compare as instants, for equality and order alike.
- lt, lte, gt and gte otherwise compare only two strings; any other pair, or a malformed table number, fails the run.
