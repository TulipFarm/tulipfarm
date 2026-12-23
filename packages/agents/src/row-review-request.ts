import { z } from 'zod';
import { asksForPreview } from './hold-phrases.ts';

const review =
  /\b(?:review\w*|approv\w*|propos\w*|draft\w*|preview\w*|before|until|check|look|confirm\w*|sign.?off)\b/i;
const reviewFirst = /\bfirst\b/i;
const reviewAction = /\b(?:show|ask|send|share|let me see|by me|my permission|my go-ahead|my ok)\b/i;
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

export function rowReviewPrefilter(turns: readonly RowReviewTurn[], tables: readonly string[] = []) {
  const recent = [...turns].reverse();
  const index = recent.findIndex(turn => turn.role === 'user');
  const latest = recent[index]?.text ?? '';
  const previous = recent[index + 1];
  const human = recent.slice(index + 1).find(turn => turn.role === 'user')?.text;
  const rowContext = (text: string) =>
    rowChange.test(text) || insert.test(text) || tables.some(table => mentionsTable(text, table));
  if (
    human &&
    rowContext(human) &&
    previous?.role === 'assistant' &&
    reviewClaim(previous.text) &&
    !previous.rowReviews?.some(receipt => rowReviewMatches(human, receipt.input, receipt.table))
  )
    return `${human}\n${latest}`;
  const kept = draftFirstRequest(turns);
  if (kept && kept !== latest && rowContext(kept)) return kept;
  const requested = review.test(latest) || (reviewFirst.test(latest) && reviewAction.test(latest));
  return requested && rowContext(latest) ? latest : undefined;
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

export function mentionsTable(text: string, table: string) {
  return new RegExp(
    `(?<![\\p{L}\\p{N}_])${table.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')}(?![\\p{L}\\p{N}_])`,
    'iu',
  ).test(text);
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
