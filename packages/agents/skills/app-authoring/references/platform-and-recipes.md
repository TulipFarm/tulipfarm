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
  - Inspect `apps.status` for available views, fields, parameters, and `blockers`. Views with blockers cannot serve traffic until a workspace human approves them — render a clear, friendly fallback state rather than crashing.
  - Handle `401` (visitor request closed) and `403` (view does not allow the operation) gracefully with plain end-user messages; never leak raw stack traces or internal IDs to visitors.

## 3. Private workspace app API

Private apps (`kind: "private"`) serve signed-in workspace members and call same-origin endpoints under `/_tulipfarm/v1/*` using the viewer's own session:

- `GET /_tulipfarm/v1/me` — current viewer identity and app role
- `/_tulipfarm/v1/tables/*` — workspace tables and rows scoped to the viewer
- `/_tulipfarm/v1/files/*` — workspace files scoped to the viewer
- `GET|POST /_tulipfarm/v1/workflows/*` — read and trigger workflows
- `GET|POST /_tulipfarm/v1/agents/*` — read and invoke workspace agents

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
