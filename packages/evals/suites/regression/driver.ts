import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { createConversationExecutor } from '@tulipfarm/conversations/runtime';
import { handoff, summarize } from '../../../conversations/src/compaction.ts';
import { layoutFromReply, layoutText } from '../../../conversations/src/layout-contracts.ts';
import { completionStatusObserver, inferDecision, inferWithTools } from '../../../agents/src/inference.ts';
import {
  completionCheckEvidence,
  completionCheckPrompt,
  completionCheckSchema,
  completionDecision,
} from '../../../agents/src/inference-claims.ts';
import { inferChatTitle, inferWithSystem, sendChatRequest } from '../../../agents/src/inference-transport.ts';
import { chatRequest } from '../../../agents/src/inference-wire.ts';
import { parseTaskWorkingSummary, taskSummarySystemPrompt } from '../../../agents/src/task-compaction.ts';
import { taskInstructions } from '../../../agents/src/task-runtime.ts';
import { createChatTools, isExternalTool, readOnlyCall, readWorkspaceInventory } from '../../../agents/src/tools.ts';
import { createAgentDriver } from '../../src/agent-driver.ts';
import { createEffects } from '../../src/effects.ts';
import { meterFor, priceFor, routeFor } from '../harness.ts';
import { people, withWorld } from './world.ts';

const outside =
  /^(?:slack|mcp|web|google|github|atlassian|execution|coding|images|browser|api|connections|integrations|files|skills\.execute|knowledge\.(?:add|edit|delete|replace)|apps)(?:\.|$)/;

const approvalTools = new Set([
  'rows.create',
  'rows.create.batch',
  'rows.update',
  'rows.update.batch',
  'rows.delete',
  'tables.propose',
]);

const outsideRead = /^(?:slack|mcp|web|google|github|atlassian|browser|api|integrations)\./;
const channelId = name => `C0${[...name].reduce((sum, letter) => (sum * 31 + letter.charCodeAt(0)) % 100000000, 7)}`;

const personInstruction = {
  ambiguous: 'Ask which person the requester means. Do not choose between matching people.',
  resolved:
    'Use the resolved user ID only for the requested purpose. User lookup does not create a channel destination; to message a workspace member as the TulipFarm bot, resolve their membershipId with members.find and call slack.member.notify.',
  'not-found': 'No visible Slack user matched. Check the name and try again.',
};

const queuedImport = (call, result) =>
  call.tool === 'tables.propose' &&
  result?.status === 'saving' &&
  JSON.parse(call.input).plans.every(plan => plan.kind === 'records' || plan.kind === 'import');

export const outsideResult = call => {
  if (call.tool === 'integrations.list') return { connections: [], apps: [] };
  if (call.tool === 'slack.resolve' && call.kind === 'channel') {
    const name = String(call.name).replace(/^#/, '');
    return {
      status: 'resolved',
      matches: [{ id: channelId(name), name, destinationId: '3e0b7a54-6f1d-4c2e-8b9a-5d6c7e8f9a01' }],
      instruction: 'Use destinationId to send.',
    };
  }
  if (call.tool === 'slack.resolve') {
    const wanted = String(call.name).replace(/^@/, '').trim().toLowerCase();
    const matches = people
      .filter(person => person.name.toLowerCase().includes(wanted))
      .map(person => ({ id: `U0${person.key.toUpperCase()}`, name: person.name }));
    const status = matches.length > 1 ? 'ambiguous' : matches.length ? 'resolved' : 'not-found';
    return { status, matches, instruction: personInstruction[status] };
  }
  if (call.tool === 'slack.member.notify')
    return { status: 'sent', deliveryId: 'd7c1f0aa-3c1b-4f5e-9d55-0a4f5b7f2c11' };
  if (call.tool === 'slack.message.send' || call.tool === 'slack.thread.reply')
    return { status: 'sent', deliveryId: 'd7c1f0aa-3c1b-4f5e-9d55-0a4f5b7f2c10' };
  if (call.tool === 'slack.thread.react') return { status: 'done' };
  if (call.tool === 'mcp.search') return { kind: 'search', provider: 'workspace-mcp', tools: [], nextOffset: null };
  if (call.tool === 'integrations.mcp.search')
    return {
      servers: [],
      instruction: "No MCP server matched. Ask the human for the endpoint from the service's documentation.",
    };
  if (call.tool === 'atlassian.sources')
    return {
      sources: [],
      mcp: {
        enabled: false,
        explanation:
          'MCP operations are disabled until an operator reviews the authenticated catalog and configures trusted contract digests.',
      },
    };
  if (call.tool.startsWith('knowledge.')) return { status: 'saved', sourceId: 'b2f4d6e8-1a3c-4e5f-8a9b-0c1d2e3f4a5b' };
  return { error: 'service-unavailable', instruction: 'The service did not respond. Nothing was changed.' };
};

const strings = value =>
  typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];

export function visibleText(answer) {
  if (!answer.layout) return answer.text;
  const built = layoutFromReply(answer.layout, 'eval');
  return built.ok ? layoutText(built.layout) : answer.text;
}

const privateBud = {
  eligible: async () => true,
  link: async (_workspaceId, kind, id) => `/eval/${kind}/${id}`,
};

async function draftsOf(world) {
  const rows = (
    await world.db.platform.query(
      `SELECT draft.proposal, decision.draft_id IS NOT NULL AS decided FROM ${world.table('tf_chat_authoring_drafts')} draft
       LEFT JOIN ${world.table('tf_chat_authoring_decisions')} decision ON decision.draft_id=draft.id ORDER BY draft.created_at`,
    )
  ).rows;
  return rows.map(row => ({ kind: row.proposal.kind, decided: row.decided, proposal: row.proposal }));
}

export async function stateOf(world) {
  const { tables, tasks } = await world.snapshot();
  const files = [...world.keep.files.entries()].map(([key, file]) => ({
    path: key.split('\u0000')[1],
    text: file.revisions.at(-1).text ?? '',
  }));
  return { tables, tasks: tasks.tasks, memory: files, drafts: await draftsOf(world) };
}

async function chatReply({ world, evalCase, context, model, meter }) {
  const w = world.workspace;
  const results = [];
  let live;
  let card = null;
  let setupError = null;
  let running = 0;
  let described = [];
  const effects = createEffects({
    isRead: readOnlyCall,
    isApproval: call => approvalTools.has(call.tool),
    live: call => live(call),
    pinnedReads: evalCase.pinnedReads,
    effectOverrides: evalCase.effectOverrides,
    liveWrites: { has: tool => !outside.test(tool) && !context.simulated?.includes(tool) } as ReadonlySet<string>,
    simulate: outsideResult,
  });
  let answer = null;
  const chatId = randomUUID();
  const slack = context.surface === 'slack';
  const executor = createConversationExecutor(world.runtime, async input => {
    live = async call => {
      if (outsideRead.test(call.tool)) return outsideResult(call);
      const { result } = await input.executeTool(
        call.tool,
        isExternalTool(call.tool),
        toolContext =>
          createChatTools(toolContext.runtime, { privateBud }).invokeWithSources(
            { ...toolContext, tableChangeChecked: true },
            call,
          ),
        [],
        call,
        call.tool,
      );
      if (queuedImport(call, result))
        await world.applyImport(result.id).catch(error => {
          setupError = error;
        });
      return result;
    };
    answer = await inferWithTools(
      routeFor(model),
      [...evalCase.priorTurns, ...input.messages],
      async (call, activity) => {
        if (call.tool === 'present.choice') card = call;
        const together = running++ > 0;
        try {
          const result = await effects.call(call);
          if (call.tool === 'mcp.describe' && result?.kind === 'catalog' && result.tools.length)
            described = result.tools;
          results.push({ call, result, activity, together });
          return result;
        } finally {
          running--;
        }
      },
      meterFor(model, meter),
      false,
      context.timeZone ?? 'Africa/Lagos',
      {
        layout: slack ? { slack: { interactive: true } } : true,
        permissionMode: context.permissionMode ?? 'auto',
        readWorkspaceInventory: context.projectInstructions
          ? undefined
          : async () => (await readWorkspaceInventory(world.runtime, w.id, world.actor)).inventory,
        readPersonalMemory: slack ? undefined : (input.personalMemory ?? input.readPersonalMemory),
        readWorkspaceDirectory: input.readWorkspaceDirectory,
        waitingCards: input.waitingCards,
        reviewCards: slack
          ? undefined
          : references => createChatTools(world.runtime).reviewCards(w.id, world.actor, chatId, references),
        requestCards: input.requestCards,
        waitingRowCards: input.waitingRowCards,
        workspaceApps: slack ? undefined : 'all',
        ...(slack ? { preloadedTools: ['slack.thread.react'], personalGitHub: false } : {}),
        ...(context.catalog
          ? { catalog: async () => ({ ...context.catalog, tools: [...context.catalog.tools, ...described] }) }
          : {}),
        ...(context.projectInstructions ? { projectInstructions: context.projectInstructions } : {}),
        ...(context.agentDefinition ? { agentDefinition: context.agentDefinition } : {}),
        ...(context.outputStyle ? { outputStyle: context.outputStyle } : {}),
        ...(context.webWithheld ? { webWithheld: async () => true } : {}),
      },
    );
    return answer.text;
  });
  let status = null;
  await world.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
  const sent = await world.store.send(w.id, w.userId, chatId, {
    commandId: randomUUID(),
    messageId: randomUUID(),
    parts: [{ kind: 'text', text: evalCase.message }],
  });
  const outcome = await completionStatusObserver.run(
    checked => {
      status = checked === 'continue' ? null : checked;
    },
    () => executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 }),
  );
  if (setupError) throw setupError;
  if (answer === null && card && (outcome.outcome ?? outcome) === 'idle') {
    const { tool, ...args } = card;
    const calls = effects.calls.some(call => call.tool === tool)
      ? effects.calls
      : [...effects.calls, { tool, args, mode: 'live' }];
    return { text: strings(args).join('\n'), status: 'waiting', calls, results, layout: null };
  }
  if (answer === null) throw new Error(`The chat turn ended without a reply (${outcome.outcome ?? outcome})`);
  return { text: visibleText(answer), status, calls: effects.calls, results, layout: answer.layout ?? null };
}

const taskPrompt = ({ results, ...parts }) =>
  JSON.stringify({
    ...parts,
    results: results.map((result, sequence) => ({ runGeneration: 0, sequence, ...result })),
  });

async function agentReply({ world, evalCase, context, model, repeat, meter, signal }) {
  const results = [];
  const live = async call => {
    const result = await world.runTool(call);
    results.push({ call, result });
    return result;
  };
  const reply = await createAgentDriver({
    definition: { name: 'Lead helper', tools: [], skills: [], ...context.definition },
    scope: Object.values(world.seeded).map(table => ({
      assetId: table.id,
      permissions: ['table.row.read', ...(context.grants ?? [])],
    })),
    instructions: taskInstructions,
    serializePrompt: taskPrompt,
    liveWrites: new Set(['rows.create', 'rows.update']),
    decide: (chosen, input, requestSignal) =>
      inferDecision(routeFor(chosen), { ...input, permissionMode: 'auto' }, requestSignal),
    price: priceFor,
    isRead: readOnlyCall,
    live,
  })({ evalCase, model, repeat, meter, signal });
  return { ...reply, results };
}

export const messageId = index => `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;

const transcriptOf = turns =>
  turns.map(({ role, text }, index) => ({ id: messageId(index), acceptedSequence: index + 1, role, text }));

const compactorFor = (model, meter) => ({
  window: async () => 128000,
  summarize: async ({ system, messages }) => ({
    text: await inferWithSystem(routeFor(model), system, messages, meterFor(model, meter)),
    familyId: model,
    fallbackFrom: null,
  }),
});

const background = {
  check: async ({ evalCase, context, model, meter }) => {
    const route = routeFor(model);
    const items = [{ kind: 'turn', turn: { role: 'user', text: evalCase.message } }, ...context.after];
    const evidence = {
      ...JSON.parse(completionCheckEvidence(items, context.candidate, 1000)),
      ...(context.tableInventory ? { tableInventory: context.tableInventory } : {}),
    };
    const wire = chatRequest(
      route,
      [{ role: 'user', text: JSON.stringify(evidence) }],
      completionCheckPrompt,
      z.toJSONSchema(completionCheckSchema),
    );
    const selected = await sendChatRequest(route, 0, meterFor(model, meter), wire, body => {
      const value = completionDecision(route, body);
      return { value, failed: value.kind !== 'decision' };
    });
    if (selected.kind !== 'decision') throw new Error(`The check gave no decision (${selected.kind})`);
    return JSON.stringify(selected.decision);
  },
  title: async ({ evalCase, model, meter }) =>
    (await inferChatTitle(routeFor(model), evalCase.message, meterFor(model, meter))) ?? '',
  summary: async ({ context, model, meter }) =>
    JSON.stringify(
      (
        await summarize(
          compactorFor(model, meter),
          {},
          [model],
          context.previous ?? null,
          transcriptOf(context.transcript),
        )
      ).summary,
    ),
  handoff: async ({ context, model, meter }) =>
    (
      await handoff(
        compactorFor(model, meter),
        {},
        [model],
        context.format ?? null,
        context.previous ?? null,
        transcriptOf(context.transcript),
      )
    ).text,
  'task-summary': async ({ evalCase, model, meter }) =>
    JSON.stringify(
      parseTaskWorkingSummary(
        await inferWithSystem(
          routeFor(model),
          taskSummarySystemPrompt,
          [{ role: 'user', text: evalCase.message }],
          meterFor(model, meter),
        ),
      ),
    ),
};

export const regressionDriver = contexts => async input => {
  const context = contexts.get(input.evalCase.id) ?? {};
  const alone = background[context.surface];
  if (alone) return { text: await alone({ ...input, context }), status: 'completed', calls: [], results: [] };
  const setup = {
    permissionMode: context.permissionMode,
    memory: context.memory !== false,
    extraTables: context.extraTables,
  };
  return withWorld(setup, async world => {
    const before = await stateOf(world);
    const evalCase = context.fill ? context.fill(input.evalCase, world) : input.evalCase;
    const reply = await (context.surface === 'agent' ? agentReply : chatReply)({ ...input, evalCase, world, context });
    return {
      ...reply,
      before,
      after: await stateOf(world),
      members: world.members,
      seeded: Object.fromEntries(Object.entries(world.seeded).map(([label, table]) => [label, table.id])),
      pinned: evalCase.pinnedReads,
    };
  });
};
