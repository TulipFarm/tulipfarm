# Try an agent in your first workspace

Start with Sales to see a proposed change before it touches a record. Each example installs independently: one table of fictional data and one reusable agent. Nothing runs at startup. There are no integrations, schedules, email tools or calendar tools.

## Set up one example

1. From a checkout with Node 26, start [local TulipFarm](../../README.md) with `tulipfarm web`. Use a fresh, disposable workspace at `http://127.0.0.1:3080` as an administrator. Complete onboarding and select a tool-capable local model (for example, via Ollama) for your team. Installation doesn't use a model; running tasks does.
2. From the repository root, run the command under the example you want. It **only prints** a browser snippet containing the complete [system package](../../packages/config/examples/system-packages/README.md). To inspect just the portable JSON, use `node examples/first-workspace/setup.ts --package sales` (or the corresponding example key).
3. Read the generated code before running it. In the local workspace tab, open Chromium DevTools → Sources → Snippets → New snippet. Paste the printed code and run it with Ctrl+Enter or Cmd+Enter. It uses the current tab's normal same-origin requests. Don't copy cookies, tokens or keys. Choose your team by number if prompted. Check the workspace and team before confirming. Cancel to stop before creating an installation.
4. On the installation page, inspect the definitions and approve only the expected package and requested changes. Review activation separately if prompted. Wait for final verification, then check **Tables** for the rows and **Agents** for the active agent. Package approval isn't approval of future task changes.
5. In **Tasks**, create a new task for each numbered prompt below. Put the prompt in the task description, give it a short title and assign it to the named agent. Wait for the result before starting the next task. Use tasks, not direct chat, for the Sales approval flow.

Running the same snippet again opens the saved installation instead of seeding duplicates or resetting edits. If blocked, resolve the reported issue and resume there. Don't replace an existing table on a name conflict. For a clean replay after rejection or edits, use a new disposable workspace. Deactivate agents you no longer need.

## Sales Assistant

[Configuration and Leads data on GitHub](https://github.com/TulipFarm/tulipfarm/blob/main/examples/first-workspace/sales.json)

```sh
node examples/first-workspace/setup.ts --snippet sales
```

1. **Find the lead:** “As of June 10, 2026, which open lead is overdue for follow-up? Explain why. Read only.”
2. **Request a proposal:** “Propose a change to Kavya’s empty Draft in Leads at Northstar. Follow up on pricing for 25 seats without quoting a price. Change only Draft, wait for my approval and send nothing.”
3. **Review in Inbox:** Check that Draft is still empty in Leads. Inspect the proposed row and fields. Reject unexpected changes. To try both paths, reject first, verify nothing changed, then repeat step 2 as a new task and approve the correct proposal.

**Expected:** Kavya is two days overdue. Omar isn't due and Jess is closed. Only after approval does Kavya’s Draft contain a follow-up about pricing for 25 seats. No email is sent. Sales has table-level update permission, not a column restriction: check the actual diff. The other four agents are read-only.

## Support Assistant

[Configuration, ticket and policies on GitHub](https://github.com/TulipFarm/tulipfarm/blob/main/examples/first-workspace/support.json)

```sh
node examples/first-workspace/setup.ts --snippet support
```

1. “Check T-87 against the policies in Support desk. Cite the applicable rule and list missing evidence.”
2. “Draft a reply to T-87. Separately explain what would change if the customer had exported data.”

**Expected:** P-1 allows review at nine days with no exports. The reply requests the invoice ID without promising a refund. An export would require a Billing decision under P-2. Nothing is sent.

## Recruiting Coordinator

[Configuration and interview windows on GitHub](https://github.com/TulipFarm/tulipfarm/blob/main/examples/first-workspace/recruiting.json)

```sh
node examples/first-workspace/setup.ts --snippet recruiting
```

1. “Find a 45-minute interview for Mira with both interviewers on February 9, 2027. Show the overlap in UTC.”
2. “Draft a 45-minute invitation with everyone's local times. Could we extend it to an hour? Don't book it.”

**Expected:** 10:00–10:45 UTC, 15:30–16:15 for Mira, 10:00–10:45 for Alex and 11:00–11:45 for Sam. No full hour fits. No event is created.

## Company Researcher

[Configuration and fictional source excerpts on GitHub](https://github.com/TulipFarm/tulipfarm/blob/main/examples/first-workspace/research.json)

```sh
node examples/first-workspace/setup.ts --snippet research
```

1. “Using only Company sources, brief me on Juniper Loom's product, customers and hiring. Cite each claim by source and date.”
2. “Reconcile the two store counts. Do we know whether the wholesale pilot launched or what revenue was?”

**Expected:** S1 describes retail inventory software and 40 stores in January. S2 reports 65 in April and a planned July pilot. S3 describes a Pune onboarding role. Neither launch nor revenue is confirmed.

## Operations Reviewer

[Configuration and dispatch records on GitHub](https://github.com/TulipFarm/tulipfarm/blob/main/examples/first-workspace/operations.json)

```sh
node examples/first-workspace/setup.ts --snippet operations
```

1. “Review Dispatch queue as of June 10, 2026. Rank only exceptions and quantify each.”
2. “Prepare a handoff for each exception owner. Explain which orders you excluded. Don't update or notify anyone.”

**Expected:** First ask Rae to check dispatch for D-10, two days late despite being fully packed. Then ask Bo to resolve the three-unit shortage on D-11. D-12 shipped; D-13 is complete and not due.

## Validate the packages offline

After `pnpm install`, run from the repository root:

```sh
pnpm exec turbo run build --filter=@tulipfarm/agents...
node examples/first-workspace/setup.ts --check
```

This parses all five packages and checks their resource dependencies with the repository compiler and a dummy team binding. It doesn't install anything or verify runtime permissions. For a live check, follow the setup and prompts above, then rerun each snippet and verify that the installation URL and row count stay the same.
