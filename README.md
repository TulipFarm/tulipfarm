# TulipFarm

**Agent harness for one person unicorns**

**Build and run your business operations with AI and agents in a shared workspace for your team. Run AI agents on your team's tables, files and workflows.** Give each agent access to the records it needs and choose which changes to review before they take effect.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset=".github/readme/review.png">
  <img src=".github/readme/tour.gif" alt="Sales Assistant finds an overdue lead, drafts a follow-up about pricing for 25 seats and saves it to Leads after approval, without sending an email.">
</picture>

Sales Assistant finds an overdue lead and drafts a follow-up about pricing for 25 seats. Approve the draft to save it to Leads. No email is sent.

[Download the 54-second demo (MP4)](https://github.com/TulipFarm/tulipfarm/releases/download/cli-v0.1.5/tulipfarm-sales-assistant.mp4) · [Try Sales Assistant locally](self-host/README.md#try-sales-assistant)

**If this is useful, [star TulipFarm on GitHub](https://github.com/TulipFarm/tulipfarm) to find it again.**

**Run locally on macOS or Linux** · Requires Docker · Open source

```sh
curl -fsSL https://tulipfarm.ai/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"
tulipfarm web
```

[First-run requirements](self-host/README.md#before-you-start) · [Other installation options](#other-installation-options) · [Self-hosting guide](https://tulipfarm.ai/docs/self-hosting/) · [Try Cloud](https://tulipfarm.ai) · [Docs](https://tulipfarm.ai/docs/)

## Inside a workspace

[Try Sales Assistant locally](self-host/README.md#try-sales-assistant) · [Download the 54-second demo (MP4)](https://github.com/TulipFarm/tulipfarm/releases/download/cli-v0.1.5/tulipfarm-sales-assistant.mp4) · [See the demo above](#tulipfarm)

<details>
<summary>Read the demo without images</summary>

Ask Sales Assistant: “As of December 20, 2026, who is overdue for follow-up in Leads? Use the table. Propose saving a short follow-up in the overdue lead’s empty Draft field. Show the row update for my approval in chat before making any change. Do not send email.”

Kavya at Northstar was due a follow-up on December 17. The other two leads are due after December 20. The review card proposes changing only Kavya's empty **Draft** to a reminder about pricing for 25 seats. Choose **Approve change**. The card shows **Applied**, and the draft is now in Leads. Nothing was emailed.

</details>

[Browse TulipFarm Packages](https://packages.tulipfarm.ai/) to preview sample records and install starter systems like Sales CRM and Support Desk.

Full-size screenshots with sample data: [Leads](.github/readme/leads.png) · [Sales Assistant](.github/readme/sales-assistant.png) · [Review the draft](.github/readme/review.png)

## Other installation options

### Run from `npm` (Node.js 22 or later)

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

New workspaces start in **Ask for risky actions**: everyday changes, such as adding or updating a row, usually run without asking. Agents wait for a person before they send, share, publish or delete. An admin can choose **Auto** to stop asking, or **Ask for permissions** to pick which changes wait.

Tasks are shared work recorded as rows, with short keys like `TUL-042`. Assigning a task to an agent starts a run, which moves through `queued`, `working`, `waiting for a person`, `done` or `failed`.

## Example: a lead review loop

Use a sample lead and a qualification guide to try this.

1. **Define the records.** Create a `Leads` **Table** with typed fields such as company, contact, deal size and status. Add field rules, and set per-table permissions to control who can access it.
2. **Add the source material.** Put the qualification guide in **Files and Knowledge**, so chats and agents can search and cite it. A **Project** can hold the team's chats, files and instructions together.
3. **Create the agent.** Give it a name, instructions, a model, any **Skills** it needs and its allowed actions. Saving an agent doesn't activate it: activate it before you assign work.
4. **Choose what waits for approval.** Hold the record update, such as marking a lead qualified, for a person's OK.
5. **Create and assign a task.** Create a task, such as `TUL-042`, and assign it to the agent, for example: _"Review this lead against the qualification guide in Knowledge. Cite the relevant guidance, list missing information and propose a status change."_ The run reaches `waiting for a person`, and the approval appears in your **Inbox**.
6. **Approve and check.** Approve the proposal, then open the lead row to confirm the change was applied.

   The review card below is from the Sales Assistant demo. It shows the exact proposed row change, waiting for **Approve change**.

   ![Sales Assistant review card showing the proposed Leads row change waiting for approval, with Approve change and Dismiss buttons.](.github/readme/review.png)

7. **Make it repeatable.** Turn the process into a **Workflow** with a trigger and approval steps. Each execution is a run.

## How the concepts differ

| Concepts                          | How they differ                                                                                                                                                                                                                                   |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tables vs Tasks**               | **Tables** hold business records such as `Customers` and `Orders`. **Tasks** track shared work assigned to a person or an agent.                                                                                                                  |
| **Agents vs Bud**                 | **Agents** are saved assistants with their own instructions, model, skills and allowed actions. **Bud** is each member's built-in personal assistant.                                                                                             |
| **Skills vs Workflows**           | **Skills** are reusable step-by-step procedures an agent follows; `SKILL.md` packages can be imported. **Workflows** are automations with triggers and approval steps.                                                                            |
| **Files, Knowledge and Projects** | **Files and Knowledge** hold material chats and agents can search and cite. **Projects** group a team's chats, files and instructions.                                                                                                            |
| **Access and Soul**               | Workspace controls cover members, teams, per-table permissions, per-team model choice and credits. **Soul** keeps Git-backed history of table and agent definitions. It doesn't version business rows, and doesn't yet cover workflows or skills. |

See [GLOSSARY.md](GLOSSARY.md) for every term and the [docs](https://tulipfarm.ai/docs/) for guides.

### Connections

Bring the tools you already use and replace them at your own pace. The repository includes connections for **Slack** (ask agents from Slack), **Google Workspace** (Gmail, Drive, Calendar), **GitHub** and **Atlassian**, plus a catalog of **351 apps** with official MCP servers.

TulipFarm can also run coding agents such as **Claude Code**, **Codex**, **Copilot CLI** and **Pi** on a GitHub repository.

## When TulipFarm fits

- **Use TulipFarm** when you want agents to run parts of your operations from shared records and knowledge, with approvals where you choose.
- **Use a workflow builder such as n8n** when you mainly need to move data between tools you already keep.
- **Use a dedicated CRM such as Twenty** when a full CRM is the main thing you need.
- **Compare with Sim** if you mainly want to build and deploy agents. TulipFarm centres on the records those agents change and the approvals around them.

**Not a fit yet** if you need supported self-hosting, version history for business rows, or published paid plans.

## Get started

**Cloud.** [Sign up at tulipfarm.ai](https://tulipfarm.ai). TulipFarm Cloud is free for now within [usage limits](https://tulipfarm.ai/pricing/). No card or automatic charges. Your first workspace includes a one-time allowance. Check Usage for your balance or contact support to request more.

**Self-host.** Free under MIT. Follow the [self-hosting guide](https://tulipfarm.ai/docs/self-hosting/) and [self-host/README.md](self-host/README.md). Self-hosted installs are unsupported: you run the servers, upgrades and security.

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

## Community

[Find an issue that needs help](https://github.com/TulipFarm/tulipfarm/issues?q=is%3Aissue+is%3Aopen+label%3A%22help+wanted%22) or read the [contribution guide](CONTRIBUTING.md).

Tell us what you're building and where you need help: [open an issue](https://github.com/TulipFarm/tulipfarm/issues), post in [r/TulipFarmAI](https://www.reddit.com/r/TulipFarmAI/) or email [hello@tulipfarm.ai](mailto:hello@tulipfarm.ai).

[CHANGELOG.md](CHANGELOG.md) · [CONTRIBUTING.md](CONTRIBUTING.md) · [SECURITY.md](SECURITY.md)

## License

[MIT License](LICENSE) (`MIT`).

<div align="center">
<br>
<sub>Your team's work, in full bloom 🌷</sub>
</div>
