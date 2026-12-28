# Platform, Recipes, SEO & Security Reference

TulipFarm hosting recipes, data-view APIs, public app metadata, security hygiene, and footer credit requirements.

## 1. `app.json` build recipes

An optional `app.json` at the app root configures how TulipFarm builds and hosts the app. Without `app.json`, files are served statically as-is (`{ "kind": "copy", "root": "." }`). Only these exact shapes (and no extra keys) are valid; `install` is optional:

- **Static folder copy (`copy`):**
  ```json
  { "kind": "copy", "root": "site" }
  ```
- **Static build (`command`) — default for Vite/React SPAs with no backend:**
  ```json
  { "kind": "command", "runtime": "node26", "install": "npm install", "command": "npm run build", "output": "dist" }
  ```
- **Node server (`server`) — required whenever a public app calls TulipFarm data views or needs server-side logic:**
  ```json
  {
    "kind": "server",
    "runtime": "node26",
    "install": "npm install",
    "command": "npm run build",
    "serve": { "port": 8080, "start": "node server.js" }
  }
  ```

Choose `command` for pure static/client-side apps (landing pages, calculators, static directories) and `server` when the app reads/mutates approved TulipFarm data views or performs server-side validation.

## 2. Public app data views (`server` apps)

Public apps never access workspace tables directly from the browser. A `server` app reads or mutates workspace table rows **only** through explicitly approved data views, and **only while answering a visitor's HTTP request**:

Set up the view yourself, before you build the app, so the brief for `apps.code.run` can carry the view ID and field IDs:

1. Read the table's field IDs with `schema.inspect`. Pick only the fields visitors need, and add a row rule whenever some rows must stay private, such as Status equal to Published on a blog.
2. Call `apps.data.create`. This gives the app no access. The person needs edit access to the app, Manage schema on the table, and each row action the view allows.
3. Call `apps.data.share`. In Auto permission mode, a workspace admin's share is approved at once. Otherwise a workspace admin approves it with `apps.data.approve`, or with **Approve** in **Data access** on the app's page.
4. When sharing or approving returns `waiting-approval`, nothing changed. Ask the person, naming the app, the table, the fields, which rows and what the app may do with them. Ask about one data view at a time. Before an approval, also say that the app's code sees every visitor's data and could mix it up between visitors. Call the same tool again only after they say yes.
5. When the result is `forbidden`, say which access is missing and who can help. If `access` is `waiting-for-admin`, say a workspace admin must approve it.

`apps.data.revoke` stops sharing and ends the app's access at once. A view can't be edited: create and share a new one, point the app at its ID, then stop sharing the old one. `apps.data.list` shows each view and whether the app has access; an admin can call it without an app to find every view that waits for approval.

- **Endpoint:** `POST ${process.env.TULIPFARM_API_URL}/v1/app-data/views/<viewId>/<operation>`
- **Required headers:**
  - `content-type: application/json`
  - `TulipFarm-Request`: copied verbatim from the incoming visitor request header (calls made outside an active visitor request fail).
- **Operations:**
  - `list`: `{ "parameters": { ... }, "query": { "limit": 50 } }` → `{ "records": [...] }`
  - `read`: `{ "parameters": { ... }, "recordId": "<uuid>" }` → `{ "record": ... }`
  - `mutate`:
    - Create: `{ "parameters": { ... }, "kind": "create", "recordId": "<new-uuid>", "values": { "<fieldId>": { "kind": "text", "value": "Hello" } } }`
    - Update: `{ "parameters": { ... }, "kind": "update", "recordId": "<uuid>", "expectedToken": "<record.token>", "values": { ... } }`
    - Delete: `{ "parameters": { ... }, "kind": "delete", "recordId": "<uuid>", "expectedToken": "<record.token>" }`
- **Error & blocker handling:**
  - Inspect `apps.status` for available views, fields, parameters, and `blockers`. Views with blockers cannot serve traffic until they are shared and approved — render a clear, friendly fallback state rather than crashing.
  - Handle `401` (visitor request closed) and `403` (view does not allow the operation) gracefully with plain end-user messages; never leak raw stack traces or internal IDs to visitors.

## 3. Private workspace app API

Private apps (`kind: "private"`) serve signed-in workspace members and call same-origin endpoints under `/_tulipfarm/v1/*` using the viewer's own session:

These are the only endpoints. Paths are relative to `/_tulipfarm/v1`; anything else is refused. Every request runs as the viewer, so each person sees and changes only what they can in TulipFarm.

- `GET /me` → `{ userId, membershipId, workspaceId, appId, appRole, mode }`
- **Tables**
  - `GET /tables?search=&after=&limit=` → `{ tables: [{ id, name, revision, rowCount }], nextCursor }`
  - `GET /tables/<tableId>` → `{ id, revision, definition }`, where `definition.fields` lists each field's `id`, `label` and `kind`
  - `GET /tables/<tableId>/rows?after=&limit=` → `{ rows: [{ id, token, values }], total, nextCursor }`, up to 100 at a time
  - `POST /tables/<tableId>/rows/query` with `{ filters, search, sort, limit, after }` → the same page shape
  - `GET /tables/<tableId>/rows/<rowId>` → one row
  - `POST /tables/<tableId>/rows` with `{ "rows": [{ "values": { ... } }] }` → `{ results: [{ status: "created", row } | { status: "failed", id, error }] }`. Check every result: some rows can fail while others are saved
  - `PATCH /tables/<tableId>/rows/<rowId>` with `{ "expectedToken": "<row.token>", "values": { ... } }`
  - `DELETE /tables/<tableId>/rows/<rowId>` with `{ "expectedToken": "<row.token>" }`
  - `GET /tables/<tableId>/requests?key=<Idempotency-Key>&kind=create|update|delete` → whether an earlier write was applied. `unknown` means not confirmed, not failed
- **Files**
  - `GET /files?parentId=&query=&after=` → `{ items, nextCursor }`
  - `GET /files/<fileId>` → file details; `GET /files/<fileId>/content` → the bytes
  - `POST /files?name=<name>&mediaType=<type>&parentId=` with the raw bytes and `Content-Type: application/octet-stream`, up to 10 MiB → the new file's details
- **Workflows**
  - `GET /workflows` → `{ workflows: [{ id, name, enabled, canRun }] }`
  - `GET /workflows/<workflowId>` → `{ id, revision, definition }`
  - `POST /workflows/<workflowId>/runs` with `{ "input": { ... } }` → `{ runId }`
  - `GET /workflows/<workflowId>/runs?before=&status=` → `{ runs, nextCursor }`; pass `nextCursor` as `before` for the next page
  - `GET /workflows/<workflowId>/runs/<runId>` → the run, with its `status` and `steps`
- **Agents**
  - `GET /agents?search=&after=` → `{ agents: [{ id, name }], nextCursor }`
  - `POST /agents/<agentId>/tasks` with `{ "text": "..." }` → the task, with its `id` and status
  - `GET /agents/tasks/<taskId>?wait=60` → the task's status and latest reply. `wait` holds the request for up to 60 seconds while the task is pending

Rules for calling it:

- **Values** are keyed by field id and tagged with their kind, for example `{ "<fieldId>": { "kind": "text", "value": "Hello" } }` or `{ "<fieldId>": { "kind": "numeric", "value": "12.50" } }`. Read `GET /tables/<tableId>` first to learn the fields.
- **Writes** (`POST`, `PATCH` and `DELETE`, except `rows/query`) need an `Idempotency-Key` header. Use a new key for each new write, such as `crypto.randomUUID()`, and the same key only to retry that same write.
- **Changed rows:** `409` with code `stale-record` means someone changed the row. Read it again, then retry with its new `token` and a new key.
- **Errors** are usually `{ "error": { "code", "message" } }`. Requests stopped before they reach the workspace return `{ "error": "<code>" }`, so handle both. If access is lost or the session ends, the reply can be an HTML page, so check `response.ok` and the content type before reading JSON.
- **Limit:** 600 requests a minute per person. On `429`, wait the number of seconds in `Retry-After`.

Never store admin tokens, secrets, or service credentials in client code.

## 4. SEO, metadata, and favicon (public apps)

Every public app's `index.html` (and server-rendered pages) should include:

- A specific, human-readable `<title>` (not `"Vite + React"` or `"tulipfarm-app"`).
- `<meta name="description" content="...">` summarizing the app in 1–2 concise sentences.
- Open Graph tags: `og:title`, `og:description`, and `og:type` (`website`).
- A clean inline SVG `<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,...">` matching the app's brand mark and accent color so tabs never request a missing `/favicon.ico`.
- Clean semantic landmarks (`<header>`, `<main>`, `<footer>`) and a single descriptive `<h1>`.

## 5. Public app security and privacy hygiene

- Never embed API keys, secrets, private workspace/member IDs, or internal URLs in client-side bundles or HTML.
- Avoid `dangerouslySetInnerHTML` and raw HTML injection; render structured React JSX or strictly sanitized output.
- Validate and bound all visitor form inputs on both the client (for fast feedback) and the server (before calling data-view mutations).
- Always set `rel="noopener noreferrer"` on external links using `target="_blank"`.

## 6. TulipFarm footer credit link (public apps)

Every **public app** must include a subtle, tasteful TulipFarm credit link unless the user explicitly asks to remove it:

- Place it inside the page `<footer>`, visible on both desktop and mobile viewports with WCAG AA contrast.
- Link to `https://tulipfarm.ai` with `target="_blank" rel="noopener noreferrer"` and understated copy such as **Built with TulipFarm**.
- Style it to harmonize with the app's own palette, typography, and spacing so it feels cohesive and intentional rather than bolted on.
