<div align="center">

<a href="https://tulipfarm.ai"><img src=".github/readme/banner.svg" alt="TulipFarm: build and run your business operations with agents. Open source. Research preview." width="100%"></a>

**AI agents handle your team's busywork, using what your company already knows. You approve what matters.** Open source, with your existing tools connected while you decide what moves in.

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0--only-188038?labelColor=202326" alt="License: AGPL-3.0-only"></a>
  <a href="https://tulipfarm.ai"><img src="https://img.shields.io/badge/status-research%20preview-e8456b?labelColor=202326" alt="Status: research preview"></a>
  <a href="https://tulipfarm.ai/docs/"><img src="https://img.shields.io/badge/docs-tulipfarm.ai%2Fdocs-188038?labelColor=202326" alt="Docs"></a>
</p>

**[Try Cloud free: $50 in credits, no card](https://tulipfarm.ai)** · [Self-host](https://tulipfarm.ai/docs/self-hosting/) · [Docs](https://tulipfarm.ai/docs/) · [Community](https://www.reddit.com/r/TulipFarmAI/)

</div>

Your operations depend on each other. Sales promises a delivery date, support finds a product issue, marketing starts a promotion, and each decision depends on records another team holds. Copying between tools slows the work and loses context.

TulipFarm puts everything a business needs in one workspace:

- **Agents** take tasks from you or your team and work from the same records and files. Your Inbox collects what waits on you.
- **Data tables** hold customers, invoices or anything you track. Field rules stop bad values before they save.
- **Workflows** repeat the work with approval steps, and survive restarts on [Temporal](https://temporal.io).
- **Context** is your files and knowledge, which chats and agents search and cite.
- **Integrations** bring in Slack, Google Workspace, GitHub, Atlassian and a catalog of 351 apps with official MCP servers.

Build one operation, then connect the next to the same information. Agents propose changes, and you approve the steps you choose.

<!-- TODO: 10-20s demo GIF: assign a task -> agent proposes an Invoices row change -> person approves -> row updates -->

## Run

Install Docker, then install the `tulipfarm` CLI with any of the options below and run `tulipfarm web`.

### macOS & Linux (`curl`)

```sh
curl -fsSL https://tulipfarm.ai/install.sh | sh
tulipfarm web
```

### macOS & Linux (Homebrew)

```sh
brew install tulipfarm/tap/tulipfarm
tulipfarm web
```

### Ubuntu / Debian (`apt-get`)

```sh
curl -fsSL https://tulipfarm.ai/apt/gpg.key | sudo gpg --dearmor -o /usr/share/keyrings/tulipfarm.gpg
echo "deb [signed-by=/usr/share/keyrings/tulipfarm.gpg] https://tulipfarm.ai/apt stable main" | sudo tee /etc/apt/sources.list.d/tulipfarm.list
sudo apt-get update && sudo apt-get install -y tulipfarm
tulipfarm web
```

### Run from `npm`

```sh
npx @tulipfarm/cli web
```

`tulipfarm web` starts TulipFarm at `http://127.0.0.1:3080` by default, signs you in locally, and opens it in your default browser. On first run it can detect local provider API keys, GitHub Copilot (`gh`), and local model servers (Ollama / LM Studio) with your confirmation. Pass `--no-open` to start without opening a browser, or run `tulipfarm promote` later to switch to a team HTTPS domain. See [self-host/README.md](self-host/README.md).

### Run from source

To run from a repository checkout (needs Docker; see [DEVELOPMENT.md](DEVELOPMENT.md) for prerequisites):

```sh
git clone https://github.com/TulipFarm/tulipfarm.git
cd tulipfarm
pnpm install
pnpm dev
```

`pnpm dev` starts PostgreSQL, Temporal, object storage, and Keep via Docker Compose, then launches the API, worker, and web app.

---

## How the work moves

```mermaid
flowchart LR
  A["Assign a task to an agent"] --> B["Agent proposes a change"]
  B --> C{"Approval required for this action?"}
  C -->|"Yes"| D["Person approves the exact proposal"]
  C -->|"No"| E["Change saves to the table row"]
  D --> E
  R["Field rules reject malformed values before any save"] -.-> E
```

Two separate checks protect your tables:

- **Field rules check format, not business meaning.** They stop a malformed value from saving.
- **Approvals check judgment.** A correctly formatted value can still be wrong for the business, so hold the actions that matter for a person's OK.

Tasks are shared work recorded as rows, with short keys like `TUL-042`. Assigning a task to an agent starts a run, which moves through `queued`, `working`, `waiting for a person`, `done` or `failed`.

## Example: an invoice review loop

Use a sample invoice and a billing policy to try this.

1. **Define the records.** Create an `Invoices` **Table** with typed fields such as vendor, amount, due date and status. Add field rules, and set per-table permissions to control who can access it.
   <!-- TODO: screenshot: Invoices table with a field rule rejecting words in the amount field -->
2. **Add the source material.** Put the billing policy in **Files and Knowledge**, so chats and agents can search and cite it. A **Project** can hold the team's chats, files and instructions together.
3. **Create the agent.** Give it a name, instructions, a model, any **Skills** it needs and its allowed actions. Saving an agent doesn't activate it: activate it before you assign work.
   <!-- TODO: screenshot: agent settings with instructions, skills, model and allowed actions -->
4. **Choose what waits for approval.** Hold the record update, such as marking an invoice ready to pay, for a person's OK.
5. **Create and assign a task.** Create a task, such as `TUL-042`, and assign it to the agent, for example: _"Review this invoice against the billing policy in Knowledge. Cite the relevant policy, list missing information and propose a status change."_ The run reaches `waiting for a person`, and the approval appears in your **Inbox**.
6. **Approve and check.** Approve the proposal, then open the invoice row to confirm the change was applied.
   <!-- TODO: screenshot: the approval awaiting review -->
7. **Make it repeatable.** Turn the process into a **Workflow** with a trigger and approval steps. Each execution is a run.

## How the concepts differ

| Concepts                          | How they differ                                                                                                                                                                                                                                   |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tables vs Tasks**               | **Tables** hold business records such as `Customers` and `Invoices`. **Tasks** track shared work assigned to a person or an agent.                                                                                                                |
| **Agents vs Bud**                 | **Agents** are saved assistants with their own instructions, model, skills and allowed actions. **Bud** is each member's built-in personal assistant.                                                                                             |
| **Skills vs Workflows**           | **Skills** are reusable step-by-step procedures an agent follows; `SKILL.md` packages can be imported. **Workflows** are automations with triggers and approval steps.                                                                            |
| **Files, Knowledge and Projects** | **Files and Knowledge** hold material chats and agents can search and cite. **Projects** group a team's chats, files and instructions.                                                                                                            |
| **Access and Soul**               | Workspace controls cover members, teams, per-table permissions, per-team model choice and credits. **Soul** keeps Git-backed history of table and agent definitions. It doesn't version business rows, and doesn't yet cover workflows or skills. |

See [GLOSSARY.md](GLOSSARY.md) for every term and the [docs](https://tulipfarm.ai/docs/) for guides.

### Connections

Bring the tools you already use and replace them at your own pace. The repository includes connections for **Slack** (ask agents from Slack), **Google Workspace** (Gmail, Drive, Calendar), **GitHub** and **Atlassian**, plus a catalog of **351 apps** with official MCP servers.

## When TulipFarm fits

- **Use TulipFarm** when you want agents to run parts of your operations from shared records and knowledge, with approvals where you choose.
- **Use a workflow builder such as n8n** when you mainly need to move data between tools you already keep.
- **Use a dedicated CRM such as Twenty** when a full CRM is the main thing you need.
- **Compare with Sim** if you mainly want to build and deploy agents. TulipFarm centres on the records those agents change and the approvals around them.

**Not a fit yet** if you need supported self-hosting, version history for business rows, or published paid plans.

## Get started

**Cloud.** [Sign up at tulipfarm.ai](https://tulipfarm.ai). The research preview is open to everyone, your first sign-up includes $50 in free credits, and no card is needed. Paid plans aren't public yet.

**Self-host.** Free under AGPL-3.0-only. Follow the [self-hosting guide](https://tulipfarm.ai/docs/self-hosting/) and [self-host/README.md](self-host/README.md). Self-hosted installs are unsupported: you run the servers, upgrades and security.

**Develop locally.** `pnpm install && pnpm dev` starts PostgreSQL, Temporal and S3-compatible storage with Docker Compose, then the apps. See [DEVELOPMENT.md](DEVELOPMENT.md) for prerequisites and commands.

## In this repository

A TypeScript monorepo using pnpm workspaces, Turborepo, and PostgreSQL with pgvector.

| Path          | Contents                                           |
| ------------- | -------------------------------------------------- |
| `apps/web`    | React web app                                      |
| `apps/api`    | HTTP API                                           |
| `apps/worker` | Temporal worker                                    |
| `apps/cli`    | Local & self-host launcher CLI (`@tulipfarm/cli`)  |
| `packages/`   | Shared domain packages                             |
| `self-host/`  | Self-hosting files ([README](self-host/README.md)) |

## Research preview and community

TulipFarm is early and changes quickly. Tell us what breaks and what you'd want an agent to do: [open an issue](https://github.com/TulipFarm/tulipfarm/issues), post in [r/TulipFarmAI](https://www.reddit.com/r/TulipFarmAI/) or email [hello@tulipfarm.ai](mailto:hello@tulipfarm.ai).

[CHANGELOG.md](CHANGELOG.md) · [CONTRIBUTING.md](CONTRIBUTING.md) · [SECURITY.md](SECURITY.md)

## License

[GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`).

<div align="center">
<br>
If TulipFarm fits how your team wants to work with agents, <a href="https://github.com/TulipFarm/tulipfarm/stargazers"><b>star the repository</b></a>.
<br><br>
<sub>Your team's work, in full bloom 🌷</sub>
</div>
