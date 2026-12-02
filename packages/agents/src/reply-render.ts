import { z } from 'zod';
import {
  followUpActionName,
  layoutComponents,
  layoutFromReply,
  layoutPromptSnippet,
  layoutSurfaceCatalogId,
  tulipfarmCatalogId,
  layoutText,
  replyRenderInputSchema,
  type ReplyRenderInput,
} from '@tulipfarm/conversations/layout-contracts';
import type { NativeTool } from './native-tools.ts';

export const replyRenderToolName = 'reply_render';
/** Checks run on a placeholder surface ID; the runtime sets the reply's message ID when it saves the layout. */
const checkSurfaceId = '00000000-0000-4000-8000-000000000000';
const asciiIdentifierPattern = '^[A-Za-z_][A-Za-z0-9_]*$';
const maxCanvasText = 300;
const maxListItem = 90;
const maxTableCell = 80;
const canvasVisuals = new Set([
  'Metric',
  'Chart',
  'Table',
  'Card',
  'Tabs',
  'Callout',
  'Badge',
  'Progress',
  'List',
  'Details',
]);

export const replyRenderTool: NativeTool = {
  name: replyRenderToolName,
  description:
    'Give your final answer as a layout of approved components, when it needs more than Markdown text. Call it alone, once all other work is done. It ends your reply.',
  // Messages are loose here: the layout reference in the prompt describes them in fewer tokens than their schema, and
  // parseReplyRender still checks every message and component.
  parameters: z.toJSONSchema(replyRenderInputSchema.extend({ messages: z.array(z.looseObject({})).min(1).max(64) }), {
    io: 'input',
    unrepresentable: 'any',
    // Providers such as Grok reject Unicode property escapes in tool schemas. The ASCII form is a subset of the
    // A2UI identifier rule, and the layout check still validates the full rule.
    override: ({ jsonSchema }) => {
      if (typeof jsonSchema.pattern === 'string' && jsonSchema.pattern.includes('\\p{'))
        jsonSchema.pattern = asciiIdentifierPattern;
    },
  }) as Record<string, unknown>,
};

/** Components and functions every reply can use: layout, forms and references to existing cards. */
const coreItems = new Set([
  'Text',
  'Heading',
  'Row',
  'Column',
  'Card',
  'Button',
  'TextField',
  'CheckBox',
  'ChoicePicker',
  'Slider',
  'DateTimeInput',
  'Embed',
  'required',
  'searchRows',
  'listMembers',
]);
const referenceLines = layoutPromptSnippet().split('\n');
const itemName = (line: string) => /^- (\w+)[ {]/u.exec(line)?.[1];
const seen = new Set<string>();
/** The reference without the other catalog's repeated rules and without the components that only reports need. */
const coreReference = referenceLines.filter(line => {
  const name = itemName(line);
  if (name) return coreItems.has(name);
  if (line.length > 20 && seen.has(line)) return false;
  seen.add(line);
  return true;
});
const moreReference = referenceLines.filter(line => {
  const name = itemName(line);
  return name !== undefined && !coreItems.has(name);
});

const canvasReports = [
  '# Canvas reports',
  'A canvas report is a designed one-page brief that a busy reader scans in under a minute, not an essay. Lead with the answer, then the evidence.',
  'Build it in this order:',
  '1. A level 1 Heading that names the decision or topic.',
  '2. A Callout with tone "success" or "info": a title with the answer or recommendation, and one or two sentences of why.',
  '3. A Row of 3 or 4 Metric components. Each shows a different headline fact or verdict, such as "Best default: Valkey" or "Lowest cost: Memcached". Do not show near-identical scores side by side.',
  '4. One Chart that carries the main comparison, with a short title and max set for fixed scales.',
  '5. A Row of one Card per option or topic. The Card title names it and its description is a short tagline. Inside: one Badge with its verdict, then a "Strengths" Text and a List, and a "Watch out for" Text and a List.',
  '6. A Table only for facts not already shown, such as setup, pricing or licensing. Cells are short phrases, not sentences.',
  '7. Details for method, assumptions and caveats, so they start collapsed.',
  'Rules:',
  '- Show each fact once. Do not repeat chart values in Metrics or a Table, or Table rows in Cards.',
  '- A Chart of scores out of 10 sets max to 10 and no unit.',
  `- A List has at most 3 items. Each item is a short phrase of at most ${maxListItem} characters, without a label such as "Strengths:".`,
  `- Table cells hold at most ${maxTableCell} characters. A Text never contains a Markdown heading and holds at most ${maxCanvasText} characters.`,
  '',
];

/**
 * The generative-UI rules every chat reply gets. The text is fixed, so provider prompt caches still hit. Charts,
 * reports and the other visual components come with {@link layoutExtras} when the request asks for them.
 */
export const generativeUiPrompt = [
  '# Answer format',
  '- Write an answer that is only text, such as prose, a list, steps or code, as Markdown text without any tool call. The reader sees it while you write it.',
  '- Length never calls for a layout. A long text answer, such as an essay, article, story, letter or long explanation, is Markdown text too, with Markdown headings for its sections. Start writing it straight away.',
  `- When the answer needs other components, such as metrics, tables, charts, cards or callouts, or belongs in Canvas, give it by calling ${replyRenderToolName}, alone, after all other work. Do not also write that answer as text.`,
  '- `summary` is one or two plain sentences that answer the question. `title` names the reply in a few words.',
  '- `placement` is "chat" for a short answer or a compact visual: at most about one screen, at most two charts, and small tables. A single fact is one Text component, optionally with a Metric.',
  '- `placement` is "canvas" when the user asks for a report, dashboard or detailed view built from those components, or the layout is larger: more than two charts or large tables.',
  '- An explicit request decides: "show it here" means chat, "open it in Canvas" means canvas.',
  '- Use numbers you got from tools or the user. Never invent data for a chart, table or metric. Say when a reading was taken.',
  '- Rows, cards and calendar events that already have their own card in the chat are not repeated. Reference an existing card with Embed and the ID from its tool result.',
  '- A Text component holds GitHub-flavored Markdown. Prefer Table and Chart components to Markdown tables and lists of numbers.',
  '- When a Chart plots values on a fixed scale, set its max to the top of that scale, such as 10 for scores out of 10 or 100 for percentages.',
  '- If the tool returns errors, fix them and call it again.',
  '',
  '# Layout messages',
  `- Send one createSurface message with every component in its \`components\` and any data in its \`dataModel\`. Its catalog is "${layoutSurfaceCatalogId}"; the surface ID is set for you.`,
  '- Component IDs are identifiers made of letters, digits and _, such as revenue_chart. One component has the ID "root".',
  '- Bind a value to the data model with {"@path": "/pointer"}. Escape a literal key that starts with @ as @@.',
  `- An Embed names its catalog: {"id": "plan_card", "component": "Embed", "@catalogId": "${tulipfarmCatalogId}", "ref": {...}}.`,
  '- Add "@accessibility" with a label when a component\'s purpose is not clear from its text, and "@checks" to form fields that need a value.',
  `- A follow-up button sends {"event": {"name": "${followUpActionName}", "userMessage": "the next question"}}; the person sees userMessage as their message.`,
  '',
  '# Forms',
  '- When you need several values from the person, such as choices, dates, amounts or names, give a short form instead of asking in prose. Keep the form to the fields you need.',
  '- Each field has a visible label and binds `value` to the data model, such as {"@path": "/form/start_date"}. Put starting values in `dataModel`.',
  '- End the form with one primary Button whose action is {"event": {"name": "submit_<what>", "userMessage": "one sentence of what is sent", "context": {"start_date": {"@path": "/form/start_date"}}}}. Its values reach you as the person\'s next message.',
  `- To let the person pick a table row or a member, fill a ChoicePicker's options with {"@call": "searchRows", "catalogId": "${tulipfarmCatalogId}", "args": {"tableId": "<table ID>"}} or {"@call": "listMembers", "catalogId": "${tulipfarmCatalogId}", "args": {}}.`,
  '- Never ask for passwords, API keys, tokens, one-time codes or card numbers in a form.',
  '',
  '# Screen actions',
  '- `screenActions` asks the browser to act on your reply while the person watches: "openInCanvas" opens it in Canvas, and "focusComponent" with a componentId moves focus to that component. Use them only when they help, such as focusing the first field of a form.',
  '',
  'Layout reference (forms and layout; charts, tables, metrics and other report components are described when a request needs them):',
  ...coreReference,
].join('\n');

/** The rest of the layout reference: the canvas report rules and the report components. */
export const layoutExtras = [...canvasReports, '', 'More layout components and functions:', ...moreReference].join(
  '\n',
);

/** Words that ask for a visual answer: a chart, report, dashboard, comparison or metrics. */
export const visualRequest = (text: string) =>
  /\b(charts?|graphs?|plot(s|ted)?|visuali[sz]e|visuals?|reports?|dashboards?|canvas|compar(e|es|ing|ison|isons)|versus|vs|metrics?|kpis?|trends?|breakdowns?|scorecards?|progress|timeline)\b/iu.test(
    text,
  );

export type ReplyRender = { ok: true; input: ReplyRenderInput; text: string } | { ok: false; error: string };

/** Report design problems in a canvas layout: text walls, long lists and cells, Markdown headings and too few visual components. */
export function canvasDesignErrors(input: ReplyRenderInput): string[] {
  if (input.placement !== 'canvas') return [];
  const components = layoutComponents(input.messages) as Record<string, unknown>[];
  const errors: string[] = [];
  for (const component of components) {
    if (component.component !== 'Text' || typeof component.text !== 'string') continue;
    if (/^\s{0,3}#{1,6}\s/mu.test(component.text))
      errors.push(`${String(component.id)}: Text contains a Markdown heading. Use a Heading or Section title.`);
    if (component.text.length > maxCanvasText)
      errors.push(
        `${String(component.id)}: Text has ${component.text.length} characters. Keep each Text under ${maxCanvasText}; turn the content into Metric, Table, Card, List or Details components.`,
      );
  }
  const byId = new Map(components.map(component => [component.id, component]));
  for (const component of components) {
    if (component.component === 'List' && Array.isArray(component.children)) {
      if (component.children.length > 3)
        errors.push(`${String(component.id)}: List has ${component.children.length} items. Keep the best 3.`);
      for (const id of component.children) {
        const item = byId.get(id);
        if (item?.component === 'Text' && typeof item.text === 'string' && item.text.length > maxListItem)
          errors.push(
            `${String(item.id)}: List item has ${item.text.length} characters. Shorten it to a phrase of at most ${maxListItem}.`,
          );
      }
    }
    if (component.component === 'Table' && Array.isArray(component.rows)) {
      const long = (component.rows as unknown[]).flatMap(row =>
        row && typeof row === 'object'
          ? Object.values(row).filter(cell => typeof cell === 'string' && cell.length > maxTableCell)
          : [],
      );
      if (long.length)
        errors.push(
          `${String(component.id)}: ${long.length} Table cells are longer than ${maxTableCell} characters. Use short phrases.`,
        );
    }
  }
  const scores = components.filter(
    component =>
      component.component === 'Metric' &&
      typeof component.value === 'string' &&
      /^\s*\d+(\.\d+)?\s*\/\s*\d+\s*$/u.test(component.value),
  );
  if (scores.length > 1 && components.some(component => component.component === 'Chart'))
    errors.push(
      `${scores.map(metric => String(metric.id)).join(', ')}: these Metrics repeat scores the Chart already shows. Make each Metric a different verdict, such as "Best default: Valkey".`,
    );
  const visuals = new Set(
    components.map(component => String(component.component)).filter(name => canvasVisuals.has(name)),
  );
  if (visuals.size < 3)
    errors.push(
      `The report uses ${visuals.size} kinds of visual component. Use at least three of: ${[...canvasVisuals].join(', ')}.`,
    );
  return errors;
}

/**
 * Checks a `reply_render` call. On success `text` is the reply's plain text, used for previews and the completion check.
 * With `design`, a canvas layout that reads as a text wall is rejected so the model rebuilds it once.
 */
export function parseReplyRender(input: unknown, options: { design?: boolean; extras?: boolean } = {}): ReplyRender {
  // A failed layout gets the rest of the reference when the prompt did not carry it, so the retry can follow it.
  const extras = options.extras ? `\n\n${layoutExtras}` : '';
  const parsed = replyRenderInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: `Invalid layout: ${z.prettifyError(parsed.error)}${extras}` };
  const checked = layoutFromReply(parsed.data, checkSurfaceId);
  if (!checked.ok)
    return {
      ok: false,
      error: `Invalid layout. Fix these and call ${replyRenderToolName} again:\n${checked.errors
        .slice(0, 20)
        .map(error => `- ${error.path}: ${error.message}`)
        .join('\n')}${extras}`,
    };
  const design = options.design ? canvasDesignErrors(parsed.data) : [];
  if (design.length)
    return {
      ok: false,
      error: `This canvas report reads like a chat reply. Rebuild it as a visual report, following the Canvas reports rules, and call ${replyRenderToolName} again:\n${design
        .slice(0, 20)
        .map(error => `- ${error}`)
        .join('\n')}${extras}`,
    };
  return { ok: true, input: parsed.data, text: layoutText(checked.layout) };
}
