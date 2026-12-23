/* oxlint-disable tulipfarm/product-copy -- Patterns that match what people type, not application copy. */
import { z } from 'zod';
import { asksForPreview, spoken, withoutBuiltBehavior } from './hold-phrases.ts';

const rowChange = /\b(?:rows?|items?|records?|entr(?:y|ies)|lines?)\b/i;
const card = /\bcards?\b/i;
const insert = /\b(?:add|insert|append)\b/i;
export type RowReviewTurn = {
  role: 'user' | 'assistant';
  text: string;
  rowReviews?: readonly { table: string; input: unknown }[];
};
export const tableCreationRequest =
  /\bnew\s+tables?\b|\b(?:create|make|build|set up)\s+(?:(?:a|an|the|new)\s+)*(?:[\w-]+\s+)?tables?\b/i;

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
    rowChange.test(text) || insert.test(text) || tables.some(table => mentionsTable(text, table));
  if (
    human &&
    rowContext(human) &&
    claim &&
    !claim.rowReviews?.some(receipt => rowReviewMatches(human, receipt.input, receipt.table))
  )
    return `${human}\n${latest}`;
  return rowContext(latest) && asksToSeeRowsFirst(latest, tables) ? latest : undefined;
}

const rowWord = '(?:rows?|items?|records?|entr(?:y|ies)|lines?)';
const change = '(?:add|insert|append|put|create|prepare|draft|propose)';
const built = '(?:agent|workflow|automation|app|skill|bot|assistant|routine)s?';
const buildRequest = new RegExp(
  String.raw`\b(?:build|create|make|set\s+up|design|write|draft|update|change|edit)\s+(?:(?!(?:tables?|in|into|to|for|\d+|${rowWord})\b)[\w'’-]+\s+){0,5}?${built}\b(?!\s+(?:(?!(?:to|that|which|and)\b)\w+\s+){0,2}?(?:tables?|status|field|column|${rowWord})\b)(?!\s+(?:in|into)\s+[^.!?\n]*\btable\b)`,
  'i',
);
const severalRows = String.raw`(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|[2-9]|\d{2,}|this|these|those|the\s+following)\s+(?:[\w-]+\s+){0,2}?${rowWord}\b`;
const separateRows = new RegExp(
  [
    String.raw`\b(?:also|separately|as\s+well|in\s+addition|plus)\b[^.!?\n]*\b${change}\b(?!\s+(?:an?\s+|the\s+|another\s+)?(?:\w+\s+)?(?:step|trigger|field|input|button|page|tool)s?\b)`,
    String.raw`\b${change}\s+(?:me\s+)?${severalRows}`,
    String.raw`\b${rowWord}\b[^.!?\n]*\b(?:for\s+(?:my|our)\s+(?:review|approval)|for\s+me\s+to\s+(?:review|check|approve)|let\s+me\s+(?:review|check|see|approve)|show\s+me)\b`,
    String.raw`\b(?:let\s+me\s+(?:review|check|see|approve)|show\s+me)\b[^.!?\n]*\b${rowWord}\b`,
  ].join('|'),
  'i',
);
const builtDetail = new RegExp(
  String.raw`\b${built}\s+(?:that|which|to)\b(?:(?!\balso\b|\b${change}\s+(?:me\s+)?${severalRows})[^.!?\n])*`,
  'gi',
);

export const asksToBuild = (turns: readonly RowReviewTurn[]) => {
  const { latest, human, claim } = latestRequest(turns);
  const text = spoken(claim && human ? `${human}\n${latest}` : latest);
  if (!buildRequest.test(text)) return undefined;
  return separateRows.test(withoutBuiltBehavior(text).replace(builtDetail, ' ')) ? 'with-rows' : 'only';
};

const reviewNoun = String.raw`(?:approvals?|reviews?|confirmation|permission|sign[\s-]?off|ok|go[\s-]?ahead)`;
const reviewVerb = '(?:approve|review|confirm|check|sign[\\s-]?off)';
const waiver = new RegExp(
  [
    String.raw`(?<!\b(?:is|was|see|got|have|there)\s+|['’]s\s+)\bno\s+(?:approval|review)\s+cards?\b`,
    String.raw`\bno\s+(?:(?:further|more|additional|extra)\s+)?${reviewNoun}\s+(?:is\s+)?(?:needed|required|necessary)\b`,
    String.raw`\bno\s+need\s+(?:for\s+me\s+)?(?:to\s+${reviewVerb}|(?:to\s+(?:ask|wait)\s+)?for\s+(?:my\s+|an?\s+)?${reviewNoun})\b`,
    String.raw`\bwithout\s+(?:(?:asking|waiting|needing|requiring|getting)\s+(?:me\s+)?(?:for\s+)?)?(?:(?:my|any|an?|the|further)\s+)?${reviewNoun}(?:\s+card)?\b`,
    String.raw`(?:\b(?:do|does)\s+not|\b(?:do|does|need)n['’]t|\bnever)\s+(?:wait|ask|need|require|have)\s+(?:for\s+)?(?:me\s+)?(?:(?:for|to)\s+)?(?:(?:my|any|an?|the|further)\s+)?(?:${reviewNoun}|${reviewVerb})(?:\s+card)?\b`,
    String.raw`\bskip\s+(?:(?:my|any|the)\s+)?${reviewNoun}(?:\s+card)?\b`,
    String.raw`\bI\s+(?:already\s+|hereby\s+)?approve\b`,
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
    String.raw`\b(?:draft|drafted|proposed)\s+(?:\w+\s+){0,2}(?:rows?|items?|records?|entr(?:y|ies)|lines?)\b`,
    String.raw`\bfor\s+(?:(?:my|our|your|a|an)\s+)?${reviewNoun}\b(?!\s+of\b)|\bfor\s+(?:me|us)\s+to\s+${reviewVerb}\b`,
    String.raw`\b(?:my|our)\s+${reviewNoun}\b`,
    String.raw`\b(?:needs?|requires?|get|await|subject\s+to)\s+(?:an?\s+|the\s+)?${reviewNoun}\b|\b${reviewNoun}\s+(?:is\s+)?(?:needed|required|first)\b`,
    String.raw`\b(?:let\s+(?:me|us)|I(?:['’]d|\s+would)?\s+(?:want|like|need)|(?:can|could|may)\s+I|so\s+(?:that\s+)?I\s+can)\b(?!\s+you\b)[^.!?\n]*\b(?:${reviewVerb}|look(?!\s+up\b))\b`,
    String.raw`\b(?:ask|check\s+with|confirm\s+with|past)\s+(?:me|us)\b`,
    String.raw`(?:\b(?:not|never)|n['’]t)\s+(?:(?:yet|been)\s+)*(?:approved|reviewed|checked|confirmed|signed\s+off)\b`,
    String.raw`\b(?:review|approval)\s+cards?\b`,
    String.raw`\b(?:after|once|until|till|unless|when|if|before)\b[^.!?\n,;]*\b(?:review|approv|confirm|check|sign|ok)\w*`,
    String.raw`\b(?:to|must|should|has|have)\s+be\s+(?:approved|reviewed|checked|confirmed|signed\s+off)\b`,
    String.raw`\b(?:before|until|till)\s+(?:you|it|this|that|these|those|they|we|I|my|any\w*|being|\w+ing|the\s+(?:new\s+)?(?:rows?|items?|records?|entr(?:y|ies)|lines?))\b`,
    String.raw`\b${reviewVerb}\b[^.!?\n]*\bfirst\b`,
  ].join('|'),
  'i',
);
const showFirst = /\b(?:show|ask|send|share|let me see|by me|my permission|my go-ahead|my ok)\b/i;
const possibleReview = /\b(?:reviews?|approvals?|approve|confirm|preview|proposal|permission|sign(?:ing)?[\s-]?off)\b/i;
const rowContent =
  /\b(?:called|named|titled)\s+[^.!?\n,;]*|(?<!\b(?:note|important|reminder|please|also|first|wait|careful|thing))\s*:(?=\s)[^.!?\n]*/gi;

function asksToSeeRowsFirst(text: string, tables: readonly string[]) {
  const own = tables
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
    asksForPreview(own) ||
    seeRowsFirst.test(own) ||
    (/\bfirst\b/i.test(own) && showFirst.test(own)) ||
    possibleReview.test(own.replace(rowContent, ' '))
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
              (rowChange.test(clause) || card.test(clause)) &&
              !/\b(?:no|not|never|nothing|cannot|unable|without)\b|n['’]t\b/i.test(clause),
          ),
    );
}

const tablePattern = (table: string) =>
  `(?<![\\p{L}\\p{N}_])${table.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')}(?![\\p{L}\\p{N}_])`;

export function mentionsTable(text: string, table: string) {
  return new RegExp(tablePattern(table), 'iu').test(text);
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
