import { z } from 'zod';
import {
  followUpActionName,
  layoutComponents,
  layoutFromReply,
  layoutPromptSnippet,
  layoutSurfaceCatalogId,
  layoutVersion,
  tulipfarmCatalogId,
  layoutText,
  replyRenderInputSchema,
  type ReplyRenderInput,
} from '@tulipfarm/conversations/layout-contracts';
import type { NativeTool } from './native-tools.ts';

export const replyRenderToolName = 'reply_render';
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
  parameters: z.toJSONSchema(replyRenderInputSchema.extend({ messages: z.array(z.looseObject({})).min(1).max(64) }), {
    io: 'input',
    unrepresentable: 'any',
    override: ({ jsonSchema }) => {
      if (typeof jsonSchema.pattern === 'string' && jsonSchema.pattern.includes('\\p{'))
        jsonSchema.pattern = asciiIdentifierPattern;
    },
  }) as Record<string, unknown>,
};

const coreItems = new Set([
  'Metric',
  'Badge',
  'Table',
  'Chart',
  'Callout',
  'Section',
  'Text',
  'Heading',
  'Row',
  'Column',
  'Card',
  'Table',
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

const supplierCard = (id: string, title: string, state: string, tone: string, text: string) => [
  { id, component: 'Card', title, children: [`${id}_state`, `${id}_text`] },
  { id: `${id}_state`, component: 'Badge', text: state, tone },
  { id: `${id}_text`, component: 'Text', text },
];

export const exampleReply = {
  placement: 'chat',
  title: 'Overdue suppliers',
  summary: 'Three supplier orders are overdue. Call Harlow first.',
  messages: [
    {
      version: '1.0',
      createSurface: {
        surfaceId: 'reply',
        catalogId: layoutSurfaceCatalogId,
        components: [
          { id: 'root', component: 'Column', children: ['answer', 'numbers', 'items'] },
          {
            id: 'answer',
            component: 'Text',
            text: "I'd call Harlow today for a firm delivery date, because two customer orders are waiting on its parts.",
          },
          { id: 'numbers', component: 'Row', children: ['late', 'value'] },
          { id: 'late', component: 'Metric', label: 'Overdue orders', value: 3, caption: 'of 14 open' },
          { id: 'value', component: 'Metric', label: 'Value held up', value: '$8,200' },
          { id: 'items', component: 'Column', children: ['harlow', 'birch', 'osei'] },
          ...supplierCard('harlow', 'Harlow Parts', '9 days late', 'error', 'Due 3 May. Two customer orders need it.'),
          ...supplierCard('birch', 'Birch Supply', '2 days late', 'warning', 'Due 10 May. Nothing is waiting on it.'),
          ...supplierCard('osei', 'Osei Packaging', '1 day late', 'warning', 'Due 11 May. Stock lasts until June.'),
        ],
      },
    },
  ],
};

export const generativeUiPrompt = [
  '# Answer format',
  'A card or a table is understood at a glance, while a paragraph has to be read. So show data, and keep words for what data cannot say.',
  `- When they ask for data, such as a count, an amount, statuses, dates, several records, a comparison or a trend, give it by calling ${replyRenderToolName}, alone, after all other work. This includes a question whose answer is one number, whatever the output style. It does not include a draft, a question or a confirmation that happens to contain data. Do not also write that answer as text.`,
  '- Pick the component by the shape of the data:',
  '  - One to four numbers: a Row of Metrics. Put what makes the number useful in its caption, such as "3 are overdue".',
  '  - One record, such as the biggest order or a single customer: always one Card. Its title is the record name, linked when you have both IDs. Inside, show its main number and state, when it has them, as a Metric and a Badge in a Row. Put any other useful fields, such as customer, date and city, in a one-row Table inside the Card. Leave out empty components. Put no Text above or below this Card.',
  '  - Two to five items to act on: a Card for each. The title names it, a Badge gives its state, and one short Text gives the date or reason.',
  '  - Six or more items, or items with the same fields: a Table with at most four columns in chat, because more will not fit. Keep headers to one or two short words and one value in each cell. When they ask for every item, show every item.',
  '  - A trend, a share or a ranking of amounts: a Chart.',
  '  - When they ask what to do and you have two or three actions: a Card titled "My recommendation", after the data. Its one child is a Text that holds a numbered Markdown list, one short line for each action, the most urgent first.',
  '  - A risk or a failure they must not miss: a Callout.',
  "- Link each workspace record you name, so the person can open it: [name](/tables/<table ID>?row=<record ID>). Use the exact record ID and its own table ID from tool results, never a display number, another record's ID or a component ID. Link the name in Card titles, Table cells and Text. Without both IDs, write the plain name. Never put these links in a draft for someone else.",
  '- Cite every fact you take from Knowledge, so the person can open the passage and check it: [title](#knowledge-citation=<citationId>), with the title and exact citationId returned for the passage that supports it. Name its location when one is given. Put the link with the fact, in the Metric caption, Card description, Table cell, Text or Callout. For a Chart, use the description of the Card around it. One link for a whole visual is enough only when the same citationId supports every fact in it. Never invent an ID or put these links in the reply `title`, `summary`, a Badge or a draft for someone else.',
  '- A long Table in chat ends with a "Show all" button that opens the real table with the query of your last `rows.list` call for it. So make that call use the exact filters and sorting of the result they asked for. You may show fewer rows, but never pick out a different subset yourself.',
  '- Answer the question they asked and stop. Do not add the runner-up, a comparison or a next step they did not ask for. "What is our biggest order?" gets that one order.',
  '- When the visual alone answers the question, such as one count, leave out the introductory Text. Otherwise put one Text above it with the point and, when they ask, what you would do first, within the reply length. That is the only Text outside a Card: never add another below. Put a definition or a note about a number in its Metric caption, such as "47 with In progress and Waiting". The person does not see `summary` in chat, so say it there. Do not repeat what the visual shows.',
  '- For a large set, show the few items that matter most, unless they ask for all, and say how many there are in all.',
  '- Never write a Markdown table, even for a short answer. Rows and columns are always a Table component.',
  '- Write everything else as Markdown text without any tool call: conversation, advice, explanations, steps, code, a one-line confirmation, a question or a draft. Length never calls for a layout. A long text answer, such as an essay, article or story, is Markdown text too, with Markdown headings for its sections. Start writing it straight away.',
  '- Put an email, message or post they will send or paste in a fenced block that opens with ```draft and a short name, such as ```draft Email to Harlow, and closes with ```. The chat shows it as a box with a Copy button. For an email, the first line is "Subject: ...", then a blank line. Use plain text with no Markdown inside, and nothing that is not part of the message. Give one block for each message.',
  '- `summary` is one or two plain sentences that answer the question. `title` names the reply in a few words.',
  '- `placement` is "chat" for a short answer or a compact visual: at most about one screen, at most two charts, and small tables. A number is a Metric, not a sentence.',
  '- `placement` is "canvas" when the user asks for a report, dashboard or detailed view built from those components, or the layout is larger: more than two charts or large tables.',
  '- An explicit request decides: "show it here" means chat, "open it in Canvas" means canvas.',
  '- Use numbers you got from tools or the user. Never invent data for a chart, table or metric. Say when a reading was taken.',
  '- The chat links to the tables you read, but that link does not show the answer, so show the rows that matter yourself. Plans, proposals, drafts to approve and calendar events that already have their own card are not repeated. Reference an existing card with Embed and the ID from its tool result.',
  '- A Text component holds GitHub-flavored Markdown. Prefer Chart to lists of numbers.',
  '- When a Chart plots values on a fixed scale, set its max to the top of that scale, such as 10 for scores out of 10 or 100 for percentages.',
  '- If the tool returns errors, fix them and call it again.',
  '',
  'Example of a data answer where record IDs are not available, not of facts to repeat. They ask: "What is overdue from our suppliers, and what would you do about it?"',
  JSON.stringify(exampleReply),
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
  'Layout reference (more components are described when a request needs them):',
  ...coreReference,
].join('\n');

export const layoutExtras = [...canvasReports, '', 'More layout components and functions:', ...moreReference].join(
  '\n',
);

export const visualRequest = (text: string) =>
  /\b(charts?|graphs?|plot(s|ted)?|visuali[sz]e|visuals?|reports?|dashboards?|canvas|compar(e|es|ing|ison|isons)|versus|vs|metrics?|kpis?|trends?|breakdowns?|scorecards?|progress|timeline)\b/iu.test(
    text,
  );

export type ReplyRender = { ok: true; input: ReplyRenderInput; text: string } | { ok: false; error: string };

const visibleLength = (text: string) => text.replace(/\[((?:\\.|[^\]\\])*)\]\([^)\s]*\)/gu, '$1').length;

export function canvasDesignErrors(input: ReplyRenderInput): string[] {
  if (input.placement !== 'canvas') return [];
  const components = layoutComponents(input.messages) as Record<string, unknown>[];
  const errors: string[] = [];
  for (const component of components) {
    if (component.component !== 'Text' || typeof component.text !== 'string') continue;
    if (/^\s{0,3}#{1,6}\s/mu.test(component.text))
      errors.push(`${String(component.id)}: Text contains a Markdown heading. Use a Heading or Section title.`);
    if (visibleLength(component.text) > maxCanvasText)
      errors.push(
        `${String(component.id)}: Text has ${visibleLength(component.text)} characters. Keep each Text under ${maxCanvasText}; turn the content into Metric, Table, Card, List or Details components.`,
      );
  }
  const byId = new Map(components.map(component => [component.id, component]));
  for (const component of components) {
    if (component.component === 'List' && Array.isArray(component.children)) {
      if (component.children.length > 3)
        errors.push(`${String(component.id)}: List has ${component.children.length} items. Keep the best 3.`);
      for (const id of component.children) {
        const item = byId.get(id);
        if (item?.component === 'Text' && typeof item.text === 'string' && visibleLength(item.text) > maxListItem)
          errors.push(
            `${String(item.id)}: List item has ${visibleLength(item.text)} characters. Shorten it to a phrase of at most ${maxListItem}.`,
          );
      }
    }
    if (component.component === 'Table' && Array.isArray(component.rows)) {
      const long = (component.rows as unknown[]).flatMap(row =>
        row && typeof row === 'object'
          ? Object.values(row).filter(cell => typeof cell === 'string' && visibleLength(cell) > maxTableCell)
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

function balancedJson(text: string, bracketInsteadOfBrace = false) {
  const open: string[] = [];
  return text.replace(/"(?:\\.|[^"\\])*"|[[\]{}]/gu, token => {
    if (token === '{' || token === '[') open.push(token);
    if (token !== '}' && token !== ']') return token;
    if (token === '}') {
      if (open.at(-1) === '{') return (open.pop(), token);
      return bracketInsteadOfBrace && open.pop() ? ']' : '';
    }
    const at = open.lastIndexOf('[');
    return at < 0 ? '' : '}'.repeat(open.splice(at).length - 1) + token;
  });
}

function withParsedMessages(input: unknown) {
  if (!input || typeof input !== 'object' || !('messages' in input) || typeof input.messages !== 'string') return input;
  for (const text of [input.messages, balancedJson(input.messages), balancedJson(input.messages, true)])
    try {
      return { ...input, messages: JSON.parse(text) as unknown };
    } catch {}
  return input;
}

const messageKinds = ['createSurface', 'updateComponents', 'updateDataModel'];
const record = z.record(z.string(), z.unknown());
const messageShape = `Each item in messages looks like {"version": "${layoutVersion}", "createSurface": {"catalogId": "${layoutSurfaceCatalogId}", "components": [...], "dataModel": {...}}}.`;

function completeMessage(value: unknown): unknown {
  const message = record.safeParse(value);
  if (!message.success) return value;
  const { version = layoutVersion, type, ...rest } = message.data;
  const named = typeof type === 'string' && messageKinds.includes(type) && !messageKinds.some(kind => kind in rest);
  if (type !== undefined && !named) return value;
  const envelope: Record<string, unknown> = named ? { [type as string]: rest } : rest;
  return {
    version,
    ...Object.fromEntries(
      Object.entries(envelope).map(([kind, body]) => {
        const fields = messageKinds.includes(kind) ? record.safeParse(body) : undefined;
        return [kind, fields?.success ? { surfaceId: checkSurfaceId, ...fields.data } : body];
      }),
    ),
  };
}

function completeMessages(input: unknown): unknown {
  const reply = record.safeParse(input);
  return reply.success && Array.isArray(reply.data.messages)
    ? { ...reply.data, messages: reply.data.messages.map(completeMessage) }
    : input;
}

export function parseReplyRender(input: unknown, options: { design?: boolean; extras?: boolean } = {}): ReplyRender {
  const extras = options.extras ? `\n\n${layoutExtras}` : '';
  const parsed = replyRenderInputSchema.safeParse(completeMessages(withParsedMessages(input)));
  if (!parsed.success) {
    const shape = parsed.error.issues.some(issue => issue.path[0] === 'messages') ? `\n${messageShape}` : '';
    return { ok: false, error: `Invalid layout: ${z.prettifyError(parsed.error)}${shape}${extras}` };
  }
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
