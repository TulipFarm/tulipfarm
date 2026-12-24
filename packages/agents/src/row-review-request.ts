/* oxlint-disable tulipfarm/product-copy -- Patterns that match what people type, not application copy. */
import { z } from 'zod';
import { asksForPreview, spoken, withoutBuiltBehavior } from './hold-phrases.ts';

const rowWord = '(?:rows?|items?|records?|entr(?:y|ies)|lines?)';
const rowMention = new RegExp(String.raw`\b${rowWord}\b`, 'i');
const card = /\bcards?\b/i;
const insert = /\b(?:add|insert|append)\b/i;
export type RowReviewTurn = {
  role: 'user' | 'assistant';
  text: string;
  rowReviews?: readonly { table: string; input: unknown }[];
};
export const tableCreationRequest =
  /\bnew\s+tables?\b|\b(?:create|make|build|set up)\s+(?:(?:a|an|the|new)\s+)*(?:[\w-]+\s+)?tables?\b/i;

const dropsDraft =
  /\b(?:just\s+(?:add|save|create|write|put|make|do|go)|go\s+ahead|proceed|no\s+(?:need|draft|preview)|(?:do\s+not|don['’]t)\s+(?:need|bother)|(?:skip|without)\s+(?:the\s+|a\s+)?(?:draft|preview|review)|never\s?mind|cancel|forget\s+(?:it|that))\b/i;
const agrees =
  /^\s*(?:yes|yep|yeah|sure|ok(?:ay)?|perfect|great|approved|lgtm|(?:looks|sounds)\s+(?:good|right|great))(?:[\s,.!]+(?:please|thanks|thank\s+you|(?:add|save|create|do|make|apply)\s+(?:it|them|that)))*[\s.!]*$/i;
const asksToSave =
  /\b(?:add|save|create|write|put|make|apply|update|change|delete|remove|activate|publish|go\s+ahead|proceed|look|looks|right|good|ok(?:ay)?|ready)\b/i;

export function draftFirstRequest(
  turns: readonly { role: string; text: string; rowReviews?: readonly unknown[] }[],
): string | undefined {
  const recent = [...turns].reverse();
  let index = recent.findIndex(turn => turn.role === 'user');
  let request = '';
  for (; recent[index]?.role === 'user'; index += 2) {
    const { text } = recent[index]!;
    request = request ? `${text}\n${request}` : text;
    if (asksForPreview(text)) return request;
    const asked = recent[index + 1];
    const question = asked?.role === 'assistant' ? asked.text.match(/[^.!?\n]*\?/g)?.at(-1) : undefined;
    if (!question || asked?.rowReviews?.length || dropsDraft.test(text)) return undefined;
    if (agrees.test(text) && asksToSave.test(question)) return undefined;
  }
  return undefined;
}

function latestRequest(turns: readonly RowReviewTurn[]) {
  const recent = [...turns].reverse();
  const index = recent.findIndex(turn => turn.role === 'user');
  const previous = recent[index + 1];
  return {
    latest: recent[index]?.text ?? '',
    human: recent.slice(index + 1).find(turn => turn.role === 'user')?.text,
    claim: previous?.role === 'assistant' && reviewClaim(previous.text) ? previous : undefined,
  };
}

export function rowReviewPrefilter(turns: readonly RowReviewTurn[], tables: readonly string[] = []) {
  const { latest, human, claim } = latestRequest(turns);
  const rowContext = (text: string) =>
    rowMention.test(text) || insert.test(text) || tables.some(table => mentionsTable(text, table));
  if (
    human &&
    rowContext(human) &&
    claim &&
    !claim.rowReviews?.some(receipt => rowReviewMatches(human, receipt.input, receipt.table))
  )
    return `${human}\n${latest}`;
  const kept = draftFirstRequest(turns);
  if (kept && kept !== latest && rowContext(kept)) return kept;
  return rowContext(latest) && asksToSeeRowsFirst(latest, tables) ? latest : undefined;
}

const rowVerb = '(?:add|insert|append|put|create|prepare|draft|propose)';
const buildKind = '(?:agent|workflow|automation|app|skill|bot|assistant|routine)s?';
const buildRequest = new RegExp(
  String.raw`\b(?:build|create|make|set\s+up|design|write|draft|update|change|edit)\s+(?:(?!(?:tables?|in|into|to|for|\d+|${rowWord})\b)[\w'’-]+\s+){0,5}?${buildKind}\b(?!\s+(?:(?!(?:to|that|which|and)\b)\w+\s+){0,2}?(?:tables?|status|field|column|${rowWord})\b)(?!\s+(?:in|into)\s+[^.!?\n]*\btable\b)`,
  'i',
);
const severalRows = String.raw`(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|[2-9]|\d{2,}|this|these|those|the\s+following)\s+(?:[\w-]+\s+){0,2}?${rowWord}\b`;
const notBuildPart = String.raw`(?!\s+(?:an?\s+|the\s+|another\s+)?(?:\w+\s+)?(?:step|trigger|field|input|button|page|tool)s?\b)`;
const separateRows = new RegExp(
  [
    String.raw`\b(?:also|separately|as\s+well|in\s+addition|plus)\b[^.!?\n]*\b${rowVerb}\b${notBuildPart}`,
    String.raw`\b${rowVerb}\s+(?:me\s+)?${severalRows}`,
    String.raw`\b${rowWord}\b[^.!?\n]*\b(?:for\s+(?:my|our)\s+(?:review|approval)|for\s+me\s+to\s+(?:review|check|approve)|let\s+me\s+(?:review|check|see|approve)|show\s+me)\b`,
    String.raw`\b(?:let\s+me\s+(?:review|check|see|approve)|show\s+me)\b[^.!?\n]*\b${rowWord}\b`,
  ].join('|'),
  'i',
);
const joined = String.raw`(?:(?:[,;]\s*|\s)(?:and|then|but)\s+(?:(?:then|also|please)\s+)*)`;
const whenItRuns = String.raw`\b(?:whenever|when\s+(?:it|an?|the|someone|new)|(?:each|every)\s+(?:time|run|hour|day|morning|evening|week|month|(?:mon|tues|wednes|thurs|fri|satur|sun)day))\b`;
const rowRequest = String.raw`${rowVerb}\b${notBuildPart}(?=[^.!?\n]*\b(?:${rowWord}|to|in|into)\b)(?![^.!?\n]*${whenItRuns})`;
const builtDetail = new RegExp(
  String.raw`\b${buildKind}\s+(?:(?:that|which)\b(?:(?!\balso\b|\b${rowVerb}\s+(?:me\s+)?${severalRows}|${joined}${rowRequest})[^.!?\n])*|to\b(?:(?!\balso\b|\b${rowVerb}\s+(?:me\s+)?${severalRows}|[,;]\s*(?:and|then)\s+(?:then\s+)?${rowRequest})[^.!?\n])*)`,
  'gi',
);
const joinedRowRequest = new RegExp(`${joined}${rowRequest}`, 'i');
const repeatedRow = new RegExp(String.raw`${joined}${rowVerb}\b[^.!?\n]*${whenItRuns}[^.!?\n]*`, 'gi');
const openingRowRequest = new RegExp(String.raw`^\s*(?:please\s+)?${rowRequest}`, 'i');
const holdRow =
  /\b(?:before\s+(?:you|it|this|that|they|saving|adding|writing|being|any\w*)|let\s+me|show\s+(?:me|it\s+to\s+me)|for\s+(?:my|our)\s+(?:review|approval|confirmation)|for\s+me\s+to|first|(?:wait\s+for|after|with|until|get)\s+my|(?:once|after|until|unless)\s+I|ask\s+me)\b|\b(?:don['’]t|do\s+not)\s+(?:save|add|write)\b/i;
const buildMention = new RegExp(String.raw`\b${buildKind}\b`, 'i');

function asksForOneRow(text: string) {
  const sentences = text.split(/(?<=[.!?])\s+|\n+/);
  return sentences.some((sentence, index) => {
    const build = buildRequest.exec(sentence);
    const opening = openingRowRequest.exec(sentence);
    if (opening && !(build && build.index <= opening.index) && holdRow.test(sentence)) return true;
    if (!build) return false;
    const rest = sentence.slice(build.index + build[0].length);
    const start = joinedRowRequest.exec(rest)?.index;
    return (
      start !== undefined &&
      [rest.slice(start), ...sentences.slice(index + 1).filter(next => !buildMention.test(next))].some(part =>
        holdRow.test(part),
      )
    );
  });
}

export const asksToBuild = (turns: readonly RowReviewTurn[]) => {
  const { latest, human, claim } = latestRequest(turns);
  const text = spoken(claim && human ? `${human}\n${latest}` : latest);
  if (!buildRequest.test(text)) return undefined;
  const request = withoutBuiltBehavior(text.replace(repeatedRow, ' ')).replace(
    builtDetail,
    match => buildMention.exec(match)![0],
  );
  return separateRows.test(request) || asksForOneRow(request) ? 'with-rows' : 'only';
};

const fieldNoun = '(?:fields?|columns?)';
const fieldRule = '(?:unique|required|optional|mandatory|hidden)';
const fieldVerb =
  '(?:add|insert|append|put|create|prepare|draft|propose|generate|set|change|update|edit|mark|move|fill|delete|remove|clear|assign|import|copy|make|rename|hide|convert)';
const fieldChange = new RegExp(
  [
    String.raw`\b(?:make|mark|set|keep|turn)\s+(?:(?!(?:to|as)\b)\S+\s+)+(?:(?:to|as)\s+unique|${fieldRule})(?=\s*$|\s+(?:in|on|across|within|and|or|so|for\s+(?:my|our|me))\b)`,
    String.raw`\b(?:must|should|needs?\s+to|has\s+to|have\s+to)\s+(?:always\s+)?be\s+${fieldRule}\b`,
    String.raw`(?:(?:\b(?:not|never)|n['’]t)\s+(?:allow|accept|permit)|\b(?:prevent|block|stop|forbid|disallow|reject))\b.*\bduplicates?\b`,
    String.raw`\b(?:add|create|insert|remove|delete|drop|rename|hide|reorder|move)\s+(?:(?!(?:from|to|in|into|for|with)\b)\S+\s+){0,6}?${fieldNoun}\b(?!.*\b(?:values?|for\s+(?:all|each|every))\b)`,
    String.raw`\b(?:change|convert|switch|turn|make)\b.*\b${fieldNoun}\b.*\s(?:to|into)\s+an?\s+(?:[\w-]+\s+){0,2}?(?:text|number|date|choice|select|checkbox|currency|e-?mail|phone|link|file)(?=\s*$|\s+(?:${fieldNoun}|type|in)\b)`,
    String.raw`\b(?:add|remove|delete|change|rename|update|set|edit)\b.*\b(?:options|choices|default(?:\s+value)?|(?:data|field|column)\s+type)\b`,
    String.raw`\brename\s+(?:(?!(?:in|from|to|on)\b)\S+\s+){0,5}?table\b`,
  ].join('|'),
  'i',
);
const nextPart = new RegExp(
  String.raw`(?<=[.!?])\s+|\n+|[,;]\s*(?=(?:(?:and|then|but|also|please)\s+)*${fieldVerb}\b)|\s+(?=(?:and|then|but|also)\s+(?:(?:then|also|please)\s+)*${fieldVerb}\b)`,
  'i',
);
const rowsKept =
  /\bso\s+(?:that\s+)?(?:no|two|each|every|all|rows|we|I|they|it|the|there)\b[^.!?\n]*|(?:\b(?:without|do\s+not|never)|\b(?:do|must|should)n['’]t)\b(?![^.!?\n]*\b(?:until|till|before|unless|yet)\b)[^.!?\n,;]*/gi;
const reviewStep = new RegExp(
  [
    String.raw`(?:\b(?:before|until|till|after|once|unless|without|do\s+not|never|if|when)|\bdon['’]t)\b.*`,
    String.raw`\b(?:add|create|prepare|draft|propose|change|update|edit|make|generate)\s+(?:it|this|that|(?:me\s+)?(?:the|an?|your|my)\s+(?:review\s+)?(?:card|draft|proposal|change|update|edit))\b`,
    String.raw`\b(?:the|an?|your|my|this|that|any)\s+(?:draft|change|update|edit)s?\b`,
  ].join('|'),
  'gi',
);
const anotherChange = new RegExp(String.raw`\b${fieldVerb}\b`, 'i');
const stoppedReview = /couldn['’]t prepare the review card/i;

const requestParts = (text: string) => text.split(nextPart).map(part => part.replace(/[\s.!?,;]+$/, ''));

export const mentionsFieldChange = (text: string) => requestParts(spoken(text)).some(part => fieldChange.test(part));

export function asksToChangeFields(turns: readonly RowReviewTurn[], tables: readonly string[] = []) {
  const onlyFields = (request: string) => {
    const text = tables.reduce(
      (rest, table) => rest.replace(new RegExp(tablePattern(table), 'giu'), '_'),
      spoken(request),
    );
    const parts = requestParts(text);
    return (
      !rowMention.test(text.replace(rowsKept, ' ')) &&
      parts.some(part => fieldChange.test(part)) &&
      parts.every(part => fieldChange.test(part) || !anotherChange.test(part.replace(reviewStep, ' ')))
    );
  };
  const { latest, human, claim } = latestRequest(turns);
  const kept = draftFirstRequest(turns);
  if (kept && kept !== latest) return onlyFields(kept);
  const retried = claim || (turns.at(-2)?.role === 'assistant' && stoppedReview.test(turns.at(-2)!.text));
  return onlyFields(latest) || Boolean(retried && human && onlyFields(`${human}\n${latest}`));
}

const reviewNoun = String.raw`(?:approvals?|reviews?|confirmation|permission|sign[\s-]?off|ok|go[\s-]?ahead)`;
const reviewVerb = '(?:approve|review|confirm|check|sign[\\s-]?off)';
const waiver = new RegExp(
  [
    String.raw`(?<!\b(?:is|was|see|got|have|there)\s+|['’]s\s+)\bno\s+(?:approval|review)\s+cards?\b`,
    String.raw`\bno\s+(?:(?:further|more|additional|extra)\s+)?${reviewNoun}\s+(?:is\s+)?(?:needed|required|necessary)\b(?!\s*\?)`,
    String.raw`\bno\s+need\s+(?:for\s+me\s+)?(?:to\s+${reviewVerb}|(?:to\s+(?:ask|wait)\s+)?for\s+(?:my\s+|an?\s+)?${reviewNoun})\b`,
    String.raw`\bwithout\s+(?:(?:asking|waiting|needing|requiring|getting)\s+(?:me\s+)?(?:for\s+)?)?(?:(?:my|any|an?|the|further)\s+)?${reviewNoun}(?:\s+card)?\b`,
    String.raw`(?:\b(?:do|does)\s+not|\b(?:do|does|need)n['’]t|\bnever)\s+(?:wait|ask|need|require|have)\s+(?:for\s+)?(?:me\s+)?(?:(?:for|to)\s+)?(?:(?:my|any|an?|the|further)\s+)?(?:${reviewNoun}|${reviewVerb})(?:\s+card)?\b`,
    String.raw`\bskip\s+(?:(?:my|any|the)\s+)?${reviewNoun}(?:\s+card)?\b`,
    String.raw`(?<=(?:^|[,;:]|\b(?:and|but|since|because|yes|yeah|ok))\s*)(?<!\b(?:for\s+(?:all|any|each|every)|always|usually|normally|generally)\b[^.!?\n]*)I\s+(?:already\s+|hereby\s+)?approve(?:\s+(?:it|them|(?:this|that|these|those|the)(?:\s+(?:new\s+)?(?:${rowWord}|change|request))?))?(?=\s*(?:[.,;!)]|$)|\s+(?:and|so)\b)(?![^.!?\n]*\?)`,
  ].join('|'),
  'gi',
);
const waiverReversed =
  /\b(?:no|not|never|nothing|none|nobody|cannot|without|until|till|before|unless|after|once|when|if|so)\b|n['’]t\b/i;
const field = String.raw`\b(?:status|stage|state|type|phase|column|field|value|label|tag|category|priority)\b["'”’]?`;
const fieldValue = new RegExp(
  [
    String.raw`${field}\s*(?:=|:|(?:set\s+to|is|as|of|should\s+be)\b)?\s*(?:(?:in|under|pending|awaiting|waiting\s+for)\s+)?(?:review|approv|draft|propos|confirm|check|preview|sign[\s-]?off)\w*`,
    String.raw`${field}\s+to\s+(?:(?:in|under|pending|awaiting|waiting\s+for)\s+(?:review|approval|confirmation)|draft|proposal|confirmed|approved|reviewed)\b`,
    String.raw`\b(?:mark|set|move|change)\b[^.!?\n,;]*?\b(?:as|to)\s+(?:in|under|pending|awaiting)\s+(?:review|approval|confirmation)\b`,
  ].join('|'),
  'gi',
);
const seeRowsFirst = new RegExp(
  [
    String.raw`(?:^|[.,;:!?\n]\s*|\b(?:and|then|please|just|you|to|also|or)\s+)(?:draft|propose|preview)\s+[\w"'“]`,
    String.raw`\bas\s+(?:an?\s+)?(?:drafts?|proposals?|previews?)\b|\bdrafts?\s+of\b`,
    String.raw`\b(?:draft|drafted|proposed)\s+(?:\w+\s+){0,2}${rowWord}\b`,
    String.raw`\bfor\s+(?:(?:my|our|your|a|an)\s+)?${reviewNoun}\b(?!\s+of\b)|\bfor\s+(?:me|us)\s+to\s+${reviewVerb}\b`,
    String.raw`\b(?:my|our)\s+${reviewNoun}\b`,
    String.raw`\b(?:needs?|requires?|get|await|subject\s+to)\s+(?:an?\s+|the\s+)?${reviewNoun}\b|\b${reviewNoun}\s+(?:is\s+)?(?:needed|required|first)\b`,
    String.raw`\b(?:let\s+(?:me|us)|I(?:['’]d|\s+would)?\s+(?:want|like|need)|(?:can|could|may)\s+I|so\s+(?:that\s+)?I\s+can)\b(?!\s+you\b)[^.!?\n]*\b(?:${reviewVerb}|look(?!\s+up\b))\b`,
    String.raw`\b(?:ask|check\s+with|confirm\s+with|past)\s+(?:me|us)\b`,
    String.raw`(?:\b(?:not|never)|n['’]t)\s+(?:(?:yet|been)\s+)*(?:approved|reviewed|checked|confirmed|signed\s+off)\b`,
    String.raw`\b(?:is|are|was|were|has|have)\s+(?:it|this|that|they|these|those|I|the\s+${rowWord})\b[^.!?\n]*\b(?:approved|reviewed|checked|confirmed)\b[^.!?\n]*\?`,
    String.raw`\b(?:review|approval)\s+cards?\b`,
    String.raw`\b(?:after|once|until|till|unless|when|if|before)\b[^.!?\n,;]*\b(?:review|approv|confirm|check|sign|ok)\w*`,
    String.raw`\b(?:to|must|should|has|have)\s+be\s+(?:approved|reviewed|checked|confirmed|signed\s+off)\b`,
    String.raw`\b(?:before|until|till)\s+(?:you|it|this|that|these|those|they|we|I|my|any\w*|being|\w+ing|the\s+(?:new\s+)?${rowWord})\b`,
    String.raw`\b${reviewVerb}\b[^.!?\n]*\bfirst\b`,
  ].join('|'),
  'i',
);
const showFirst = /\b(?:show|ask|send|share|let me see|by me|my permission|my go-ahead|my ok)\b/i;
const possibleReview = /\b(?:reviews?|approvals?|approve|confirm|preview|proposal|permission|sign(?:ing)?[\s-]?off)\b/i;
const rowContent =
  /\b(?:called|named|titled)\s+[^.!?\n,;]*|(?<!\b(?:note|important|reminder|please|also|first|wait|careful|thing))\s*:(?=\s)[^.!?\n]*/gi;

function asksToSeeRowsFirst(text: string, tables: readonly string[]) {
  const requestText = tables
    .reduce(
      (rest, table) =>
        rest.replace(
          new RegExp(String.raw`\b((?:to|into|in|from)\s+(?:(?:the|my|our)\s+)?)${tablePattern(table)}`, 'giu'),
          '$1_',
        ),
      spoken(text),
    )
    .replace(fieldValue, ' _ ')
    .split(/(?<=[.!?])\s+|\n+/)
    .map(sentence =>
      sentence.replace(waiver, (phrase, offset: number) =>
        waiverReversed.test(sentence.slice(0, offset)) ? phrase : ' _ ',
      ),
    )
    .join('\n');
  return (
    asksForPreview(requestText) ||
    seeRowsFirst.test(requestText) ||
    (/\bfirst\b/i.test(requestText) && showFirst.test(requestText)) ||
    possibleReview.test(requestText.replace(rowContent, ' '))
  );
}

function reviewClaim(text: string) {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .some(
      sentence =>
        !sentence.trim().endsWith('?') &&
        sentence
          .split(/[;:,]|\s(?:but|and|so|because)\s/i)
          .some(
            clause =>
              /\b(?:review\w*|approv\w*|propos\w*|draft\w*)\b/i.test(clause) &&
              (rowMention.test(clause) || card.test(clause)) &&
              !/\b(?:no|not|never|nothing|cannot|unable|without)\b|n['’]t\b/i.test(clause),
          ),
    );
}

const tablePattern = (table: string) =>
  `(?<![\\p{L}\\p{N}_])${table.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')}(?![\\p{L}\\p{N}_])`;

export function mentionsTable(text: string, table: string) {
  return new RegExp(tablePattern(table), 'iu').test(text);
}

const answeredForm = z.object({
  answer: z.union([
    z.object({ kind: z.literal('text'), text: z.string() }),
    z.object({ kind: z.literal('choices'), choiceIds: z.array(z.string()) }),
  ]),
  answer_schema: z.object({ choices: z.array(z.object({ id: z.string(), label: z.string() })).default([]) }),
});

export function formAnswer(call: unknown, output: unknown) {
  if (!z.object({ tool: z.literal('present.choice') }).safeParse(call).success) return [];
  const form = answeredForm.safeParse(output);
  if (!form.success) return [];
  const { answer, answer_schema } = form.data;
  return answer.kind === 'text'
    ? [answer.text]
    : answer_schema.choices.filter(choice => answer.choiceIds.includes(choice.id)).map(choice => choice.label);
}

export function rowReviewMatches(request: string, input: unknown, table?: string) {
  if (table && !mentionsTable(request, table)) return false;
  if (!input || typeof input !== 'object') return false;
  const call = z.object({ rows: z.array(z.unknown()).optional() }).safeParse(input);
  if (!call.success) return false;
  const count = request.match(
    /\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(?:new\s+)?(?:rows?|records?|entries|items?)\b/i,
  )?.[1];
  const words = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
  return !count || (Number(count) || words.indexOf(count.toLowerCase()) + 1) === (call.data.rows?.length ?? 1);
}
