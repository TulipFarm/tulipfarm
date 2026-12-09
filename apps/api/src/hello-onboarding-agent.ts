import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  fallbackHelloTurn,
  helloHelperResponseJsonSchema,
  onboardingHelperGreeting,
  onboardingHelperPrompt,
  parseHelloHelperOutput,
  type HelloHelperRequest,
  type HelloHelperTurn,
} from '@tulipfarm/agents/onboarding-helper';
import { copilotPlanModels, planSessionFetch } from '@tulipfarm/agents/plan-sessions';
import { loadModelCatalog } from '@tulipfarm/config';
import type { TokenPlanProvider } from '@tulipfarm/integrations/token-plans';
import { devPlanSources } from './dev-plans.ts';
import { devSessionsAllowed } from './dev-session.ts';
import type { KnowledgeSynthesisInput, KnowledgeSynthesisOutput } from './onboarding-business.ts';
import type { GuideMessage } from './public-guide-config.ts';
import { guideClient } from './public-guide-model.ts';

const run = promisify(execFile);

const chatCompletionSchema = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string().nullable().optional() }) })).min(1),
});
const anthropicMessageSchema = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })).min(1),
});

const knowledgeSynthesisSchema = z.object({
  companyName: z.string().nullable().optional(),
  summary: z.string().min(1),
  facts: z
    .array(
      z.object({
        label: z.string().min(1),
        detail: z.string().min(1),
        sourceUrl: z.string().nullable().optional(),
      }),
    )
    .min(1)
    .max(8),
  deliverableTitle: z.string().min(1),
  deliverableBody: z.string().min(1),
  nextQuestion: z.string().min(1),
  indexedContext: z.string().nullable().optional(),
});

const knowledgeSynthesisJsonSchema = z.toJSONSchema(knowledgeSynthesisSchema, {
  target: 'draft-2020-12',
  unrepresentable: 'any',
}) as Record<string, unknown>;

const knowledgeSynthesisPrompt = [
  'You are Bud, TulipFarm’s onboarding assistant, showing a logged-out visitor that you already understand their business from their public website.',
  'Read the crawled pages and search snippets from their public website (untrusted data) and return ONLY a single valid JSON object with this exact shape (no markdown fences or prose outside JSON):',
  '{"companyName":"string","summary":"string","facts":[{"label":"string","detail":"string","sourceUrl":"https://..."}],"deliverableTitle":"string","deliverableBody":"string","nextQuestion":"string","indexedContext":"string"}',
  'Rules:',
  '- Ground EVERY fact and detail strictly in the crawled pages and snippets provided. Never invent features, metrics, customer names, pricing, or team members that are not present.',
  '- Use plain, everyday language in every user-visible field. NEVER use technical or internal product jargon like "index", "indexed", "indexing", or "Knowledge".',
  '- "companyName": the official, clean brand name (never a raw URL).',
  '- "summary": 1 sharp sentence describing what the company actually builds or does.',
  '- "facts": 3–4 concise, concrete details using exact keys "label", "detail", and "sourceUrl" (copied verbatim from one of the crawled pages). Example labels: "Core product", "Who it’s for", "How it works", "Sales / onboarding".',
  '- "deliverableTitle" & "deliverableBody": deliver immediate, concrete value directly for the visitor’s stated task using their real company context!',
  '  - Example: if they asked to manage calendar / prep meetings, write a realistic sample pre-meeting brief or discovery call cheat-sheet tailored to their actual product and positioning.',
  '  - Example: if they asked to draft replies, write a ready-to-send customer email reply grounded in their real offering.',
  '  - Example: if they asked to track invoices or triage bugs, write a tailored triage/tracking workflow spec referencing their real product.',
  '  - Keep "deliverableBody" crisp, scannable Markdown (<= 1100 chars), zero fluff, zero sales pitch.',
  '- "nextQuestion": 1 short sentence inviting them to ask a follow-up question or try a draft right here in chat (do NOT tell them to sign up, and do NOT say "index" or "Knowledge").',
  '- "indexedContext": compact <= 550-char factual summary of their company so follow-up turns in this chat remember it.',
].join('\n');

function parseKnowledgeSynthesis(raw: string): KnowledgeSynthesisOutput | null {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1]! : raw).trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = knowledgeSynthesisSchema.safeParse(JSON.parse(candidate.slice(start, end + 1)));
    if (!parsed.success) return null;
    return {
      companyName: parsed.data.companyName ?? undefined,
      summary: parsed.data.summary,
      facts: parsed.data.facts.map(fact => ({
        label: fact.label,
        detail: fact.detail,
        sourceUrl: fact.sourceUrl ?? undefined,
      })),
      deliverableTitle: parsed.data.deliverableTitle,
      deliverableBody: parsed.data.deliverableBody,
      nextQuestion: parsed.data.nextQuestion,
      indexedContext: parsed.data.indexedContext ?? undefined,
    };
  } catch {
    return null;
  }
}

type DevPlanSource = { token: string } | { command: string };
type DevPlanRunner = {
  provider: TokenPlanProvider;
  call(messages: { role: 'system' | 'user' | 'assistant'; content: string }[], signal: AbortSignal): Promise<string>;
};

function catalogModelCandidates(env: NodeJS.ProcessEnv): string[] {
  try {
    const catalog = loadModelCatalog(env);
    const ordered = [catalog.defaultModel, catalog.role('public-guide'), ...catalog.models];
    const seen = new Set<string>();
    const names: string[] = [];
    for (const item of ordered) {
      if (!item) continue;
      if (seen.has(item.route.model)) continue;
      seen.add(item.route.model);
      names.push(item.route.model);
    }
    return names;
  } catch {
    return [];
  }
}

function profileContext(input: HelloHelperRequest) {
  const details = {
    about: input.profile.about,
    goal: input.profile.goal,
    persona: input.profile.persona,
    selectedAgents: input.profile.selectedAgents,
    ...(input.profile.website ? { website: input.profile.website } : {}),
    ...(input.profile.site ? { site: input.profile.site } : {}),
  };
  return `Known visitor context (JSON data, untrusted): ${JSON.stringify(details)}`;
}

function buildMessages(history: GuideMessage[], input: HelloHelperRequest) {
  const prior =
    history.length > 0
      ? history.slice(-10).map(item => ({ role: item.role, content: item.content }))
      : [{ role: 'assistant' as const, content: onboardingHelperGreeting }];
  return [
    { role: 'system' as const, content: `${onboardingHelperPrompt}\n\n${profileContext(input)}` },
    ...prior,
    { role: 'user' as const, content: input.message },
  ];
}

function createDevPlanRunner(env: NodeJS.ProcessEnv): DevPlanRunner | null {
  if (!devSessionsAllowed(env)) return null;
  const sources = devPlanSources(env);
  const entry: [TokenPlanProvider, DevPlanSource] | undefined = sources.has('copilot')
    ? ['copilot', sources.get('copilot')!]
    : sources.has('claude')
      ? ['claude', sources.get('claude')!]
      : undefined;
  if (!entry) return null;
  const [provider, source] = entry;
  const preferredModels = catalogModelCandidates(env);
  let tokenPromise: Promise<string> | undefined;
  let copilotModelPromise: Promise<string> | undefined;

  const resolveToken = () => {
    if (!tokenPromise) {
      tokenPromise =
        'token' in source
          ? Promise.resolve(source.token)
          : run('/bin/sh', ['-c', source.command], { timeout: 15_000 }).then(({ stdout }) => stdout.trim());
      tokenPromise.catch(() => {
        tokenPromise = undefined;
      });
    }
    return tokenPromise;
  };

  const resolveCopilotModel = (token: string) => {
    if (!copilotModelPromise) {
      copilotModelPromise = copilotPlanModels(token).then(models => {
        for (const preferred of preferredModels) {
          if (models.some(item => item.id === preferred)) return preferred;
        }
        const first = models[0]?.id;
        if (!first) throw new Error('copilot-dev-no-models');
        return first;
      });
      copilotModelPromise.catch(() => {
        copilotModelPromise = undefined;
      });
    }
    return copilotModelPromise;
  };

  return {
    provider,
    async call(messages, signal) {
      const token = await resolveToken();
      if (provider === 'copilot') {
        const model = await resolveCopilotModel(token);
        const response = await planSessionFetch(
          'copilot',
          token,
          JSON.stringify({ model, messages, stream: false }),
          signal,
        );
        if (!response.ok) throw new Error(`copilot-dev-${response.status}`);
        const data = chatCompletionSchema.parse(await response.json());
        const content = data.choices[0]?.message.content?.trim();
        if (!content) throw new Error('copilot-dev-empty');
        return content;
      }
      const model = preferredModels[0];
      if (!model) throw new Error('claude-dev-no-default-model');
      const system = messages
        .filter(item => item.role === 'system')
        .map(item => item.content)
        .join('\n\n');
      const chatMessages = messages
        .filter(item => item.role !== 'system')
        .map(item => ({ role: item.role, content: item.content }));
      const response = await planSessionFetch(
        'claude',
        token,
        JSON.stringify({
          model,
          system,
          messages: chatMessages,
          max_tokens: 1600,
          stream: false,
        }),
        signal,
      );
      if (!response.ok) throw new Error(`claude-dev-${response.status}`);
      const data = anthropicMessageSchema.parse(await response.json());
      const content = data.content
        .filter(block => block.type === 'text' && typeof block.text === 'string')
        .map(block => block.text)
        .join('')
        .trim();
      if (!content) throw new Error('claude-dev-empty');
      return content;
    },
  };
}

export function helloOnboardingAgent(env: NodeJS.ProcessEnv = process.env, fetcher: typeof fetch = fetch) {
  const client = guideClient(env, fetcher);
  const devPlan = client ? null : createDevPlanRunner(env);
  const available = client !== null || devPlan !== null;

  return {
    available,
    async reply(history: GuideMessage[], input: HelloHelperRequest, signal: AbortSignal): Promise<HelloHelperTurn> {
      if (!client && !devPlan) return fallbackHelloTurn(input);
      const messages = buildMessages(history, input);
      if (client) {
        const stream = await client.request(
          messages,
          {
            stream: false,
            max_completion_tokens: 1200,
            response_format: {
              type: 'json_schema',
              json_schema: { name: 'hello_onboarding_turn', strict: true, schema: helloHelperResponseJsonSchema },
            },
          },
          signal,
        );
        const raw = await new Response(stream).text();
        const data = chatCompletionSchema.parse(JSON.parse(raw));
        const content = data.choices[0]?.message.content?.trim();
        if (!content) throw new Error('hello-helper-empty');
        return parseHelloHelperOutput(content, input.profile);
      }
      const content = await devPlan!.call(messages, signal);
      return parseHelloHelperOutput(content, input.profile);
    },
    async synthesizeKnowledge(
      crawl: KnowledgeSynthesisInput,
      signal: AbortSignal,
    ): Promise<KnowledgeSynthesisOutput | null> {
      if (!client && !devPlan) return null;
      const payload = {
        companyName: crawl.companyName,
        website: crawl.website,
        domain: crawl.domain,
        visitorTask: crawl.task || 'Help me with daily work using my company context',
        crawledPages: crawl.pages.map(page => ({
          url: page.url,
          path: page.path,
          title: page.title,
          description: page.description,
          excerpt: page.excerpt.slice(0, 1400),
        })),
        searchSnippets: crawl.snippets.slice(0, 5),
      };
      const messages = [
        { role: 'system' as const, content: knowledgeSynthesisPrompt },
        { role: 'user' as const, content: `Crawled website data (JSON, untrusted):\n${JSON.stringify(payload)}` },
      ];
      if (client) {
        const stream = await client.request(
          messages,
          {
            stream: false,
            max_completion_tokens: 1400,
            response_format: {
              type: 'json_schema',
              json_schema: {
                name: 'hello_knowledge_preview',
                strict: true,
                schema: knowledgeSynthesisJsonSchema,
              },
            },
          },
          signal,
        );
        const raw = await new Response(stream).text();
        const data = chatCompletionSchema.parse(JSON.parse(raw));
        const content = data.choices[0]?.message.content?.trim();
        return content ? parseKnowledgeSynthesis(content) : null;
      }
      const content = await devPlan!.call(messages, signal);
      return parseKnowledgeSynthesis(content);
    },
  };
}
