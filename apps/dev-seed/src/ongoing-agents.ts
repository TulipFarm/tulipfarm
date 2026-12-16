import { createAgentAuthoring } from '@tulipfarm/agents/authoring';
import { createSavedAgentService } from '@tulipfarm/agents/saved-service';
import { createAgentSetup } from '@tulipfarm/agents/setup';
import { createConversations } from '@tulipfarm/conversations';
import { createConversationExecutor } from '@tulipfarm/conversations/runtime';
import { withGitHubSourceAuthorization } from '@tulipfarm/github/source-runtime';
import type { WorkflowTrigger } from '@tulipfarm/workflows/contracts';
import { createWorkspaceTableAuthoring } from '@tulipfarm/workspaces/table-authoring';
import type { SeedContext } from './context.ts';
import { recordEntity } from './manifest.ts';
import { text, type Options } from './options.ts';
import { stableId } from './random.ts';
import { ensureTable } from './tables.ts';
import { ensureMember, ensureTeam, ensureUser, ensureWorkspace, seedEmailDomain, workspaceUrl } from './workspace.ts';

type OngoingChatSpec = {
  key: string;
  title: string;
  turns: Array<{ user: string; assistant: string }>;
};

type OngoingAgentSpec = {
  key: string;
  name: string;
  instructions: string;
  prompt: string;
  triggers: Array<{ key: string; trigger: WorkflowTrigger }>;
  chats: OngoingChatSpec[];
};

async function drain(executor: ReturnType<typeof createConversationExecutor>, workspaceId: string) {
  for (let round = 0; round < 10; round++) {
    const due = await executor.due(workspaceId);
    if (!due.length) return;
    for (const work of due) await executor.process(work);
  }
}

export async function seedOngoingAgents(context: SeedContext, options: Options) {
  const owner = await ensureUser(context, `dev@${seedEmailDomain}`, 'Dev User');
  const workspace = await ensureWorkspace(context, owner, {
    slug: text(options.workspace, 'seed-ongoing-agents'),
    name: 'TulipFarm HQ',
    scenario: 'ongoing-agents',
  });
  const teammate = await ensureUser(context, `mia.member@${seedEmailDomain}`, 'Mia Member');
  const member = await ensureMember(context, workspace, owner, teammate, 'member');
  const team = await ensureTeam(context, workspace, owner, {
    key: 'operations',
    name: 'Operations',
    description: 'Core workspace operations team',
    members: [teammate.email],
  });

  const contacts = await ensureTable(context, workspace, owner, {
    template: 'contacts',
    teamId: team.id,
    rows: 12,
  });
  const orders = await ensureTable(context, workspace, owner, {
    template: 'orders',
    teamId: team.id,
    rows: 12,
  });

  const specs: OngoingAgentSpec[] = [
    {
      key: 'ea',
      name: 'EA',
      instructions:
        'Act as an executive assistant. Keep an ongoing briefing thread with daily priorities, calendar holds, and decision items.',
      prompt: 'Prepare the daily executive briefing and highlight decisions that need sign-off.',
      triggers: [
        { key: 'weekday-briefing', trigger: { kind: 'cron', expression: '0 9 * * 1-5', timezone: 'Asia/Kolkata' } },
        { key: 'manual-checkin', trigger: { kind: 'event', name: 'briefing_requested' } },
      ],
      chats: [
        {
          key: 'ea',
          title: 'Monday executive briefing',
          turns: [
            {
              user: 'Give me the Monday morning executive briefing and what needs my sign-off today.',
              assistant:
                'Good morning. Three items need your decision before noon: Q2 hiring budget approval, the enterprise SLA draft, and the customer webinar date.',
            },
            {
              user: 'Send the enterprise SLA draft over to legal and block 30 minutes at 3pm for hiring budget review.',
              assistant:
                'Done. Calendar holds are sent for 3:00 PM IST and legal has the latest SLA redlines. Next briefing is queued for tomorrow at 9:00 AM.',
            },
          ],
        },
        {
          key: 'ea-hiring',
          title: 'Q2 hiring budget review',
          turns: [
            {
              user: 'Pull together the headcount variance and recruiter notes ahead of the 3pm budget review.',
              assistant:
                'Two senior engineering roles are approved in the Q2 plan; one design backfill is pending final sign-off from finance.',
            },
          ],
        },
      ],
    },
    {
      key: 'researcher-1',
      name: 'Researcher 1',
      instructions:
        'Monitor competitors, pricing shifts, and product launches. Maintain an ongoing research thread with concise comparisons.',
      prompt: 'Scan recent competitor updates and summarize notable pricing or feature changes.',
      triggers: [
        { key: 'hourly-watch', trigger: { kind: 'interval', minutes: 60 } },
        { key: 'signal-webhook', trigger: { kind: 'webhook' } },
        { key: 'weekly-digest', trigger: { kind: 'cron', expression: '0 18 * * 5', timezone: 'UTC' } },
      ],
      chats: [
        {
          key: 'researcher-1',
          title: 'Competitor SSO pricing',
          turns: [
            {
              user: 'Track pricing and launch announcements from our top five workflow automation competitors.',
              assistant:
                'Tracking enabled across all five vendors. Two shipped seat-based pricing updates this week — full breakdown is saved in your research notes.',
            },
            {
              user: 'Compare their enterprise SSO tiers against our current packaging.',
              assistant:
                'Updated the comparison table: three competitors gate SAML behind annual contracts above $25k, while we include it on Pro.',
            },
          ],
        },
      ],
    },
    {
      key: 'content-strategy',
      name: 'Content Strategy',
      instructions:
        'Plan editorial angles, blog outlines, and launch checklists. Keep every draft iteration in this ongoing conversation.',
      prompt: 'Review the editorial calendar and propose the next high-leverage content piece.',
      triggers: [
        { key: 'editorial-cadence', trigger: { kind: 'cron', expression: '0 10 * * 1,4', timezone: 'UTC' } },
        { key: 'launch-checklist', trigger: { kind: 'once', at: '2026-12-22T09:00:00Z', timezone: 'UTC' } },
      ],
      chats: [
        {
          key: 'content-strategy',
          title: 'Ongoing chats blog draft',
          turns: [
            {
              user: 'Outline this week’s blog post on ongoing agent conversations versus one-off chats.',
              assistant:
                'Drafted a 4-section outline covering context retention, multi-trigger automation, and live team handoffs. Ready for your edits.',
            },
            {
              user: 'Tighten the intro hook and add two real workflow examples.',
              assistant:
                'Mia added a customer quote and I updated the intro with the EA daily briefing and inbound order triage examples.',
            },
          ],
        },
      ],
    },
    {
      key: 'customer-desk',
      name: 'Customer Desk',
      instructions:
        'Watch incoming Orders and Contacts changes, triage urgent accounts, and keep a single running thread of escalations.',
      prompt: 'Inspect the latest order or contact update and flag priority customer requests.',
      triggers: [
        { key: 'new-order', trigger: { kind: 'row', tableId: orders.tableId, event: 'created' } },
        { key: 'contact-updated', trigger: { kind: 'row', tableId: contacts.tableId, event: 'updated' } },
        { key: 'support-webhook', trigger: { kind: 'webhook' } },
      ],
      chats: [
        {
          key: 'customer-desk',
          title: 'Acme #ORD-1042 expedited',
          turns: [
            {
              user: 'Watch new Orders and flag any enterprise account with priority shipping or billing discrepancies.',
              assistant:
                'Watching the Orders and Contacts tables now. I will post a summary here whenever a high-priority order lands.',
            },
            {
              user: 'Did anything come in from Northwind or Acme in the last hour?',
              assistant:
                'Acme placed an expedited order (#ORD-1042) 18 minutes ago. Account owner has been notified and the delivery window is confirmed.',
            },
          ],
        },
        {
          key: 'customer-desk-northwind',
          title: 'Northwind billing check',
          turns: [
            {
              user: 'Verify whether Northwind’s annual renewal invoice was updated with the new seat count.',
              assistant: 'Confirmed — finance updated Northwind to 45 seats and reissued the renewal PDF this morning.',
            },
          ],
        },
      ],
    },
    {
      key: 'coo-academy',
      name: 'COO Academy',
      instructions:
        'Maintain operational playbooks, onboarding SOPs, and weekly ops review checklists in an ongoing thread.',
      prompt: 'Audit stalled onboarding steps and prepare the weekly operations standup agenda.',
      triggers: [
        { key: 'weekly-ops', trigger: { kind: 'cron', expression: '0 8 * * 1', timezone: 'UTC' } },
        { key: 'incident-event', trigger: { kind: 'event', name: 'ops_incident' } },
      ],
      chats: [
        {
          key: 'coo-academy',
          title: 'Onboarding SOP checklist',
          turns: [
            {
              user: 'Review our onboarding SOP and highlight the steps that stall most often.',
              assistant:
                'Access provisioning and security questionnaire handoffs account for 64% of onboarding delays. I drafted a two-step checklist to automate both.',
            },
            {
              user: 'Turn that checklist into a Monday ops standup prompt.',
              assistant:
                'Saved to the Monday 8:00 AM trigger. Every week I will list stalled accounts and assign the next action owner.',
            },
          ],
        },
      ],
    },
    {
      key: 'finance',
      name: 'Finance',
      instructions:
        'Track invoices, cloud spend variance, and monthly close readiness inside a single ongoing finance conversation.',
      prompt: 'Check overdue invoices and summarize monthly spend against budget.',
      triggers: [
        { key: 'monthly-close', trigger: { kind: 'cron', expression: '0 9 1 * *', timezone: 'UTC' } },
        { key: 'new-contact', trigger: { kind: 'row', tableId: contacts.tableId, event: 'created' } },
      ],
      chats: [
        {
          key: 'finance',
          title: 'Monthly burn & overdue invoices',
          turns: [
            {
              user: 'Summarize open invoices over 30 days and current monthly burn variance.',
              assistant:
                'Two invoices are past 30 days ($14,200 total). Cloud infra spend is 6% under forecast this month; full reconciliation is attached.',
            },
          ],
        },
      ],
    },
    {
      key: 'paired',
      name: 'Paired',
      instructions:
        'Act as an engineering pair watching CI webhooks and flaky test trends, reporting status in an ongoing thread.',
      prompt: 'Check recent CI runs and summarize any failing shards or regressions.',
      triggers: [
        { key: 'ci-webhook', trigger: { kind: 'webhook' } },
        { key: 'flaky-check', trigger: { kind: 'interval', minutes: 30 } },
      ],
      chats: [
        {
          key: 'paired',
          title: 'Main branch CI watch',
          turns: [
            {
              user: 'Keep an eye on main branch CI and ping me here if any browser shard fails twice.',
              assistant:
                'Monitoring CI webhooks and running a 30-minute health check. All shards on main are green right now.',
            },
          ],
        },
      ],
    },
    {
      key: 'legal-reviewer',
      name: 'Legal Reviewer',
      instructions: 'Review customer MSAs, DPAs, and redlines, flagging non-standard liability or indemnity clauses.',
      prompt: 'Check incoming contract redlines and summarize clauses requiring counsel approval.',
      triggers: [
        { key: 'docusign-webhook', trigger: { kind: 'webhook' } },
        { key: 'weekly-legal', trigger: { kind: 'cron', expression: '0 11 * * 3', timezone: 'UTC' } },
      ],
      chats: [],
    },
    {
      key: 'sales-sdr',
      name: 'Sales SDR',
      instructions: 'Enrich new inbound contacts, qualify enterprise leads, and draft tailored outreach follow-ups.',
      prompt: 'Qualify newly created contacts and summarize high-intent enterprise accounts.',
      triggers: [
        { key: 'new-lead', trigger: { kind: 'row', tableId: contacts.tableId, event: 'created' } },
        { key: 'crm-webhook', trigger: { kind: 'webhook' } },
      ],
      chats: [],
    },
    {
      key: 'hiring-coordinator',
      name: 'Hiring Coordinator',
      instructions:
        'Track active engineering candidates, summarize interview scorecards, and flag scheduling bottlenecks.',
      prompt: 'Review open hiring pipelines and highlight candidates waiting on feedback.',
      triggers: [{ key: 'daily-hiring', trigger: { kind: 'cron', expression: '0 16 * * 1-5', timezone: 'UTC' } }],
      chats: [],
    },
    {
      key: 'security-triage',
      name: 'Security Triage',
      instructions: 'Triage dependency advisories, webhook security alerts, and SOC 2 evidence checks.',
      prompt: 'Review incoming security alerts and escalate any high-severity findings.',
      triggers: [
        { key: 'alert-webhook', trigger: { kind: 'webhook' } },
        { key: 'incident-signal', trigger: { kind: 'event', name: 'security_alert' } },
        { key: 'hourly-scan', trigger: { kind: 'interval', minutes: 60 } },
      ],
      chats: [],
    },
  ];

  const service = createSavedAgentService(context.runtime);
  const setup = createAgentSetup(context.runtime);
  const conversations = createConversations(context.runtime);
  const existing = new Set((await service.list(workspace.id, owner.id, { limit: 100 })).agents.map(agent => agent.id));
  const writer = createWorkspaceTableAuthoring();

  try {
    const prepare = createAgentAuthoring(withGitHubSourceAuthorization(writer.runtime)).withWriter(
      writer.prepareAgentRevision,
    );

    for (const spec of specs) {
      const id = stableId(workspace.id, 'ongoing-agent', spec.key);
      recordEntity(workspace, 'agents', {
        id,
        label: spec.name,
        url: workspaceUrl(workspace.slug, `agents/${id}`),
      });

      if (!existing.has(id)) {
        const { currentSoulRevision } = await service.context(workspace.id, owner.id);
        const draft = await setup.saveDraft(workspace.id, owner.id, id, {
          requestId: stableId(id, 'draft'),
          expectedVersion: 0,
          expectedSoulRevision: currentSoulRevision,
          expectedSavedRevision: null,
          expectedPolicyVersion: 0,
          expectedActivationIds: [],
          expectedWorkflowRevision: null,
          expectedWorkflowGeneration: null,
          setup: {
            definition: {
              name: spec.name,
              instructions: spec.instructions,
              tools: [],
              skills: [],
            },
            owningTeamId: team.id,
            policy: {
              grants: [],
              personGrants: [{ membershipId: member.membershipId, permissions: ['read', 'invoke'] }],
            },
            enrollment: [],
            scope: [],
            limits: [],
            taskLimits: { toolCalls: 100, activeMilliseconds: 300000, credits: 100 },
            slackSender: 'user',
            slackChannels: [],
            prompt: spec.prompt,
            runLimits: { toolCalls: 20, activeMilliseconds: 120000, credits: 20 },
            triggers: spec.triggers.map(item => ({
              id: stableId(id, 'trigger', item.key),
              trigger: item.trigger,
            })),
          },
        });
        const command = await setup.publish(workspace.id, owner.id, id, {
          requestId: stableId(id, 'publish'),
          version: draft.version,
          digest: draft.digest,
          decision: 'activate',
          consent: { replaceChannels: [] },
        });
        const definition = await setup.definitionCommand(workspace.id, owner.id, command.commandId);
        let status = definition.status;
        for (let attempt = 0; status === 'preparing' && attempt < 5; attempt++)
          status = (await prepare.prepare(workspace.id, definition.commandId)).status;
        if (status !== 'accepted') throw new Error(`Seed agent ${spec.name} definition ended as ${status}`);
        const result = await setup.advance(workspace.id, owner.id, command.commandId);
        if (result.status !== 'active')
          throw new Error(`Seed agent ${spec.name} setup ended as ${result.status}: ${result.error}`);
      }

      for (const chatSpec of spec.chats) {
        const chatId = stableId(workspace.id, 'ongoing-chat', chatSpec.key);
        await conversations.create(workspace.id, owner.id, {
          commandId: stableId('ongoing-chat-create', chatId),
          chatId,
          agentId: id,
        });

        const replies = new Map(chatSpec.turns.map(turn => [turn.user, turn.assistant]));
        const executor = createConversationExecutor(context.runtime, async ({ messages }) => {
          const latest = messages.at(-1);
          const promptText = !latest
            ? ''
            : 'text' in latest
              ? latest.text
              : latest.content.flatMap(part => (part.type === 'text' ? [part.text] : [])).join('\n');
          return replies.get(promptText) ?? chatSpec.turns.at(-1)?.assistant ?? 'Ready to help.';
        });

        for (const [turnIndex, turn] of chatSpec.turns.entries()) {
          await conversations.send(workspace.id, owner.id, chatId, {
            commandId: stableId('ongoing-chat-send-v3', chatId, turnIndex),
            messageId: stableId('ongoing-chat-message-v3', chatId, turnIndex),
            parts: [{ kind: 'text', text: turn.user }],
          });
          await drain(executor, workspace.id);
        }

        const chat = await conversations.read(workspace.id, owner.id, chatId);
        if (chat.title !== chatSpec.title) {
          await conversations.rename(workspace.id, owner.id, chatId, {
            commandId: stableId('ongoing-chat-rename', chatId, chatSpec.title),
            expectedRevision: chat.titleRevision,
            title: chatSpec.title,
          });
        }
        recordEntity(workspace, 'chats', {
          id: chatId,
          label: chatSpec.title,
          url: workspaceUrl(workspace.slug, `agents/${id}/chats/${chatId}`),
        });
      }
    }
  } finally {
    await writer.close();
  }

  context.log(`Seeded ${specs.length} ongoing conversation agents with multiple trigger types in ${workspace.slug}.`);
}
