/* oxlint-disable tulipfarm/product-copy -- Patterns that match what people type, not application copy. */
const quoted =
  /"[^"\n]*"|“[^”\n]*”|«[^»\n]*»|`[^`\n]*`|(?<![\p{L}\p{N}_'’])['‘](?=\S)(?!\d|(?:em|cause|til|tis|twas)(?![\p{L}\p{N}_]))(?:[^'’‘\n]|(?<=\p{L})['’](?=\p{L}))*['’](?![\p{L}\p{N}_])/giu;
const clause = String.raw`(?:(?!\bbut\b)[^.!?\n,;])*`;
const afterColon = new RegExp(
  String.raw`(?<!\b(?:note|important|reminder|ps|fyi|rules?|please|also|clear|want|need|remember|first|wait|careful|one\s+thing))\s*:(?=\s)${clause}`,
  'gi',
);
const reported = new RegExp(
  String.raw`\b(?:say(?:s|ing)?|(?:tell|telling|ask|asking|remind|reminding|e-?mail|emailing|messag(?:e|ing)|inform|informing)\s+(?!me\b|us\b)(?:the\s+)?[\w'’-]+\s+(?:that|to|if|whether|I(?=['’\s])|we(?=['’\s])))\b${clause}`,
  'gi',
);
const builtKind = /\b(?:agent|workflow|skill|automation|app|bot|assistant|routine|rule)s?\b/i;
const builtBehavior =
  /\b(?:it|they|(?:the|this)\s+(?:agent|workflow|skill|automation|app))\s+(?:should|must|can|will|needs?\s+to|has\s+to|have\s+to)\b(?!\s+(?:not\s+)?(?:be|stay|remain)\b)[^.!?\n]*/gi;

const labelledContent =
  /\b(?:rows?|tasks?|notes?|titles?|to-?dos?|items?|records?|entry|reminder)\s*:(?=\s)[^.!?\n]*/gi;
const conditionLead = String.raw`\b(?:when|if|once|after|until|till|unless)\s+I(?:['’]ve|\s+have)?\s+`;
const checkedInOrOut = new RegExp(String.raw`${conditionLead}check(?:ed)?\s+(?:in|out)\b`, 'gi');
const conditionOnSomethingElse = new RegExp(
  String.raw`${conditionLead}(?:confirm|review|check|say|sign)\w*\s+(?!(?:it|this|that|them|these|those|so|yes|ok|go)\b)\w+`,
  'gi',
);

export const spoken = (text: string) => text.replace(quoted, ' _ ');
export const instructions = (text: string) => spoken(text).replace(afterColon, ' ').replace(reported, ' ');

const negated = String.raw`(?:don['’]t|do\s+not|never|without)\s+(?:(?:actually|just|even|automatically|ever)\s+)?`;
const clauseEnd = String.raw`(?=\s*(?:[.,;!?)]|$)|\s+(?:yet|until|till|before|unless|without|but|and|or|for\s+now|right\s+now|just|to|on|in)\b)`;
const pronoun = String.raw`(?:it|this|that|them|these|those|anything)`;

export const withoutBuiltBehavior = (text: string) => (builtKind.test(text) ? text.replace(builtBehavior, ' ') : text);
const firstOfAll = String.raw`first(?=\s*(?:[.,;:!?)]|$)|\s+(?:and|then|before|so|please)\b)`;
const beforeChange = String.raw`before(?=\s*(?:[.,;:!?)]|$)|\s+(?:you|it|that|this|they|we|any\w*|\w+ing)\b)`;
const beforeActing = String.raw`(?:${firstOfAll}|${beforeChange})`;

const aLook = String.raw`(?:(?:take|have|get)\s+)?a\s+(?:quick\s+|closer\s+|good\s+)?look`;
const inspect = String.raw`(?:see|review|check|read|look|approve|confirm|${aLook})`;

const waived = String.raw`\b(?:no\s+need(?:\s+for\s+you)?\s+to|needn['’]t|(?:don['’]t|do\s+not|never)(?:\s+(?:need|have|bother)(?:\s+to)?)?)\s+`;
const joinedAsk = String.raw`(?:[,;]\s*|\b(?:and|but)\s+)(?:please\s+)?ask\s+before\s+`;
const outsideWork = String.raw`(?:send(?:ing)?|repl(?:y|ying)|respond(?:ing)?|post(?:ing)?|email(?:ing)?|messag(?:e|ing)|contact(?:ing)?|notify(?:ing)?|forward(?:ing)?|tweet(?:ing)?|pay(?:ing)?|buy(?:ing)?|purchas(?:e|ing)|refund(?:ing)?|spend(?:ing)?|book(?:ing)?|escalat(?:e|ing))\b(?!\s+(?:it|this|that|the\s+(?:agent|workflow|skill|table|app))\b)`;
const askBeforeAnyChange = new RegExp(String.raw`${joinedAsk}(?:you\b|\w+ing\b)`, 'i');
const newInstruction = String.raw`,(?=\s*(?:(?:and|then|so|but)\s+)?(?:put|place|use|add|make|keep|set|list|sort|order|start|create|include|give|with)\s+(?:the|an?|it|this|that|them|my|our)\b)`;

const askedToShow = new RegExp(
  [
    String.raw`\blet\s+(?:me|us)\s+${aLook}\b`,
    String.raw`\bI(?:['’]d|\s+would)?\s+(?:want|need|like)\s+(?:to\s+)?${aLook}\b`,
    String.raw`(?<!${waived})\b(?:show|send|give|tell)\s+(?:me|us|it\s+to\s+me)\b`,
    String.raw`\bI(?:['’]d|\s+would)?\s+(?:want|need|like|have)\s+to\s+(?:see|review|check|read|look|approve|confirm)\b`,
  ].join('|'),
  'i',
);
const willLook = new RegExp(String.raw`\b(?:I(?:['’]ll|\s+will)|(?:can|could|may)\s+(?:I|we))\s+${inspect}\b`, 'i');
const instructionBreak = new RegExp(String.raw`;|${newInstruction}`, 'i');
const firstOfAllWord = new RegExp(String.raw`\b${firstOfAll}`, 'i');
const beforeChangeWord = new RegExp(String.raw`\b${beforeChange}`, 'i');
const beforeActingWord = new RegExp(String.raw`\b${beforeActing}`, 'i');

const followedBy = (text: string, lead: RegExp, after: RegExp) => {
  const match = lead.exec(text);
  return !!match && after.test(text.slice(match.index + match[0].length));
};

const looksBeforeActing = (text: string) =>
  text
    .split(/[.!?\n]+/)
    .some(
      sentence =>
        followedBy(sentence, askedToShow, beforeActingWord) ||
        followedBy(sentence, willLook, beforeChangeWord) ||
        sentence.split(instructionBreak).some(part => followedBy(part, willLook, firstOfAllWord)),
    );

const waitForPerson = new RegExp(
  [
    String.raw`(?<!${waived})\brun\s+(?:it|this|that|them|the\s+[\w-]+)\s+(?:by|past)\s+(?:me|us)\b`,
    String.raw`(?:^|[.!?\n]\s*)(?:please\s+)?ask\s+before\s+(?:you\b|\w+ing\b)`,
    String.raw`${joinedAsk}(?!(?:you\s+)?${outsideWork})(?:you\b|\w+ing\b)`,
    String.raw`\b(?:let\s+(?:me|us)\s+(?:see|review|check|read|look|approve|confirm)|(?:wait|hold)\s+for\s+(?:me|my)|(?:check|confirm)\s+with\s+(?:me|us)|ask\s+(?:me|us)\s+(?:first|before)|for\s+(?:my|our)\s+(?:review|approval|confirmation))\b`,
    String.raw`\b(?:draft|preview)\s+only\b|\b(?:just|only)\s+(?:a\s+)?(?:draft|preview|proposal)\b`,
  ].join('|'),
  'i',
);

const personChecks = /\bfor\s+(?:me|us)\s+to\s+(?:review|check|approve|confirm|look\s+(?:at|over))\b/gi;
const checkedDraft = /\b(?:drafts?|rows?|records?|entries)\b/i;
const describedPart = /\b(?:with|has|have|having|contain\w*|includ\w*|where|that|which|to)\b/i;
const notWaiting =
  /\bsend\w*\b|(?:\b(?:no|not|never|without)\b|n['’]t\b)[^,;]*$|\b(?:eas|hard|simpl|quick|fast|clear|better|long|enough|necessary|needed|required)\w*$/i;

const asksPersonToCheck = (text: string) =>
  text.split(/[.!?\n]+/).some(sentence =>
    [...sentence.matchAll(personChecks)].some(match => {
      const lead = sentence.slice(Math.max(0, match.index - 300), match.index).trimEnd();
      return checkedDraft.test(lead) && !notWaiting.test(lead) && !(builtKind.test(lead) && describedPart.test(lead));
    }),
  );

const draftedText = String.raw`(?:e-?mails?|messages?|repl(?:y|ies)|posts?|letters?|notes?|documents?|summar(?:y|ies)|announcements?|responses?)`;
const draftedRows = new RegExp(
  String.raw`\bdraft\s+(?:(?!(?:about|to|for|with|in|into|on|from|of|that|which|and|or|but|as|blog|journal|diary|is|are|draft)\b)(?!${draftedText}\s+(?!(?:rows?|records?|entry|entries)\b))[\w'’-]+\s+){0,6}?(?:rows?|records?|entry|entries)\b(?!-)`,
  'gi',
);
const draftVerbLead =
  /(?:^|[,;:)]|\b(?:and|then|also|please|now|just|bud|let['’]?s|help\s+me|(?:can|could|would|will)\s+you|(?:want|need|like)\s+(?:you\s+)?to))\s*$/i;
const refusesDraft = /\b(?:no|not|never|without)\b|n['’]t\b/i;
const bareDraft = /^draft\s+(?:rows?|records?|entry|entries)$/i;
const describesDraft = /^\s+(?:should|must|need|are|is|were|was|have|has|can|that|which)\b/i;

const asksToDraftRows = (text: string) =>
  text.split(/[.!?\n]+/).some(sentence =>
    [...sentence.matchAll(draftedRows)].some(match => {
      const lead = sentence.slice(Math.max(0, match.index - 300), match.index).trim();
      if (!draftVerbLead.test(lead) || refusesDraft.test(lead.split(/[,;]/).at(-1)!)) return false;
      if (builtKind.test(lead) && describedPart.test(lead)) return false;
      const after = sentence.slice(match.index + match[0].length).slice(0, 40);
      return !bareDraft.test(match[0]) || (!describesDraft.test(after) && (!lead || match[0].startsWith('d')));
    }),
  );

const preview = new RegExp(
  [
    String.raw`(?:^|[.!?\n]\s*)(?:please\s+)?(?:preview|dry[\s-]run)\b`,
    String.raw`\bpreview\s+(?:${pronoun}|first|before)\b|\b(?:show|give|see|want|need)\s+(?:me\s+)?(?:a|the)\s+preview\b`,
    String.raw`\b(?:do|as|with)\s+a\s+dry[\s-]run\b|\bdry[\s-]run\s+(?:it|this|first|only)\b|\bwould\s+look\s+like\b`,
    String.raw`\b${negated}(?:sav|creat|publish|apply|commit|persist|add|insert)(?:e|ing)?\s+${pronoun}${clauseEnd}`,
    String.raw`\b(?:don['’]t|do\s+not)\s+(?:save|create|publish|apply|commit|persist)(?=\s*(?:[.,;!]|$)|\s+yet\b)`,
    String.raw`\b(?:review|approve|confirm)\s+(?:it|this|that)\s+(?:first|before)\b`,
    String.raw`(?<!\bsend\w*\b[^.!?\n]{0,80})\bfor\s+(?:review|approval|confirmation)(?=\s+first\b|\s*(?:[.,!]|$))`,
  ].join('|'),
  'i',
);

const outward =
  '(?:send|run|execut|e-?mail|messag|repl(?:y|ies)|post|call|proceed|merg|push|submit|publish|shar|forward|book|invit)(?:e|t?ing)?';
const changing = '(?:open|comment|creat|delet|cancell?|clos)(?:e|ing)?';
const outwardThing = String.raw`(?:(?:the|a|an|any|that|this)\s+)?(?:[\w-]+\s+)?(?:e-?mails?|messages?|repl(?:y|ies)|pull\s+requests?|PRs?|issues?|tickets?|events?|invites?|invitations?|meetings?|branch(?:es)?|commits?)`;

const holdSend = new RegExp(
  [
    String.raw`\b${negated}(?:${outward}|${changing})(?:\s+${pronoun})?${clauseEnd}`,
    String.raw`(?:^|[.,;!?\n]\s*|\b(?:but|and|so|please)\s+)(?:please\s+)?(?:don['’]t|do\s+not)\s+${outward}\b(?!\s+(?:any\s+)?(?:duplicates?|copies)\b)`,
    String.raw`\b(?:don['’]t|do\s+not|without)\s+(?:\w+\s+)?${changing}\s+${outwardThing}\b`,
    String.raw`\b(?:just|only)\s+(?:write|prepare|compose)\b|\bsav(?:e|ing)\s+(?:(?:it|this|that|the\s+\w+)\s+)?(?:as|to|in)\s+(?:(?:a|my|the)\s+)?drafts?\b`,
    String.raw`\bbefore\s+you\s+(?:send|post|publish|submit|merge)\b`,
    String.raw`\bI(?:['’]ll|\s+will)\s+(?:send|post|merge|submit|publish|share)(?:\s+(?:${pronoun}|the\s+(?:e-?mail|message|reply)))?(?=\s*(?:[.,;!]|$)|\s+(?:myself|later|tomorrow|when|once|after|from)\b)`,
    String.raw`\bhold\s+off(?:\s+(?:on\s+)?(?:\w+ing\s+)?(?:it|this|that|them|\w+ing))?(?=\s*(?:[.,;!?)]|$)|\s+(?:until|till|for\s+now)\b)`,
    String.raw`(?:^|[.,;!?\n]\s*|\bbut\s+)not\s+yet(?=\s*(?:[.,;!]|$))`,
  ].join('|'),
  'i',
);

const notChanging =
  /\b(?:don['’]t|do\s+not)\s+(?:save|create|publish|apply|commit|persist|add|insert|update|change|delete|build|make)\b/i;
const notSending = new RegExp(String.raw`\b(?:don['’]t|do\s+not)\s+(?:\w+\s+)?(?:${outward}|${changing})\b`, 'i');
const notNow = /\b(?:yet|for\s+now|right\s+now)\b/i;
const refusesForNow = (text: string, lead: RegExp, after: RegExp) =>
  text.split(/[.!?\n,]+/).some(part => followedBy(part, lead, after));

const draftedMessage = /\bdraft\s+(?:me\s+)?(?:an?|the)\s+(?:[\w-]+\s+){0,3}(?:e-?mail|reply|message|response)\b/gi;
const thenSends = /\b(?:send|deliver|post\s+(?:it|this|that|them)|and\s+(?:post|publish|share))\b/i;
const draftsMessageOnly = (text: string) => {
  const last = [...text.matchAll(draftedMessage)].at(-1);
  return !!last && !thenSends.test(text.slice(last.index + last[0].length));
};

export const conditionalApprovalPhrase =
  /\b(?:(?:after|once|until|till|unless|when|if|pending|await(?:ing)?|subject\s+to|(?<!(?:n['’]t|not|no|never)\s+)(?:needs?|requires?|get))\s+my\s+(?:approv|confirm|permission|review|sign[\s-]?off|go[\s-]?ahead|ok)|(?:after|once|until|till|unless|when|if)\s+I(?:['’]ve|\s+have)?\s+(?:approv|confirm|review|check|ok|sign|say))\w*/i;

const automation = String.raw`(?:the|this)\s+(?:new\s+)?(?:agent|workflow|automation)`;
const off = String.raw`(?:(?:(?:turned|switched|shut)[\s-]+)?off|inactive|disabled|deactivated)`;
const unlessNegated = String.raw`(?<!(?:n['’]t|\bnot|\bnever)\s+)`;
const inactive = new RegExp(
  [
    String.raw`\b(?:don['’]t|do\s+not|never|without|not)\s+(?:be\s+|yet\s+)?(?:activat(?:e|ed|ing|ion)|enabl(?:e|ed|ing)|start(?:ed|ing)?|turn(?:ed|ing)?\s+(?:(?:it|this|${automation})\s+)?on)(?:\s+(?:it|this|that|them|${automation}))?${clauseEnd}`,
    String.raw`${unlessNegated}\b(?:leave|leaving|keep|keeping|create|save|make)\s+(?:it|this|them|both|${automation})\s+(?:${off}|paused|as\s+a\s+draft)\b`,
    String.raw`(?<!\b(?:that|which|who)\s+)${unlessNegated}\b(?:stay|keep|leave|save)\s+${off}\b`,
    String.raw`(?:^|[.;\n]\s*|\b(?:it|this|them|${automation})\s*,?\s+(?:but\s+)?)(?:turned|switched)\s+off\s+for\s+now\b`,
    String.raw`\b(?:create|make|build|add|save|set\s+up)\s+(?:me\s+)?(?:an?\s+|the\s+)?(?:new\s+)?(?:${off}|paused)\s+(?:\w+\s+)?(?:agent|workflow|automation)\b`,
    String.raw`\b(?:agent|workflow|automation)\s+as\s+a\s+draft\b|\bdraft\s+only\b`,
    String.raw`\bI(?:['’]ll|\s+will)\s+(?:activate|enable|start\s+it|turn\s+(?:it\s+)?on)\b`,
  ].join('|'),
  'i',
);

const waitsForPerson = (text: string) => {
  const own = withoutBuiltBehavior(spoken(text));
  return (
    waitForPerson.test(own) ||
    looksBeforeActing(own) ||
    (!builtKind.test(text) && askBeforeAnyChange.test(own)) ||
    conditionalApprovalPhrase.test(
      own
        .replace(checkedInOrOut, ' ')
        .replace(labelledContent, content => content.replace(conditionOnSomethingElse, ' ')),
    )
  );
};

const requestedCard = /\b(?:review|approval)\s+cards?\b/i;
const theCard = String.raw`(?:(?:an?|the|these|those|this|that|your|my|last|first|separate|individual)\s+){0,2}(?:review|approval)\s+cards?\b`;
const cardAsTopic = new RegExp(
  [
    String.raw`(?<!\b(?:how|what)\s+)\babout\s+${theCard}`,
    String.raw`\b(?:explain\w*|describ\w*)\s+${theCard}`,
    String.raw`\b(?:how|what|why)\s+(?:(?:is|are|do|does|did|can)\s+|to\s+(?:use|read|handle)\s+)?${theCard}`,
    String.raw`\bwhy\s+(?:did|do|does)\s+(?:you|it)\s+(?:give|show|send|need|want)\s+(?:(?:me|us)\s+)?${theCard}`,
    String.raw`\bI(?:['’]ve|\s+have)?\s+(?:already\s+|just\s+)?(?:approved|accepted|clicked|pressed)\s+(?:(?:[\w'’-]+\s+){0,3}(?:in|on|from|through)\s+)?${theCard}`,
  ].join('|'),
  'i',
);
const cardForMe =
  /\b(?:(?:give|show|send|get|make)\s+(?:me|us)|I(?:['’]d|\s+would)?\s+(?:want|need|like))\s+(?:(?:an?|one|separate|individual|its\s+own)\s+){0,2}cards?\s+(?:for|per|on)\s+(?:each|every)\b/i;
const separateCard =
  /\b(?:(?:separate|individual|own)\s+(?:[\w-]+\s+)?(?:approval|review)\s+cards?|(?:approval|review)\s+cards?\s+(?:for|per|on)\s+(?:each|every)|(?:approve|review|confirm)\s+(?:each|every|individual)\s+(?:archive|action|change|step|operation|write))\b/i;
const refusal = /\b(?:no|not|never|without|instead\s+of|skip(?:ping)?|forget(?:ting)?|omit(?:ting)?)\b|n['’]t\b/i;
const refusals = new RegExp(refusal.source, 'gi');
const onlyAfter = /\b(?:until|till|unless|before)\b/i;
const firstCard = /\bcards?\b/i;
const clauseBreak = /[.!?\n,;:]+|\s[-–—]+\s|\b(?:and|but|then|so)\b/i;

const buildsKind = /\b(?:creat|build|mak|design|writ|set\s+up)\w*\b/i;
const cardOnTheRequest =
  /\bwith\s+(?:(?:an?|one|separate|individual|its\s+own)\s+)+(?:approval|review)\s+cards?\s*(?:$|first\b|please\b|for\s+(?:me|us)\b)/i;
const describesBuild = (part: string) =>
  buildsKind.test(part) && builtKind.test(part) && describedPart.test(part.replace(cardOnTheRequest, ' '));
const buildDetail =
  /,(?=\s*(?:with|including|that|which|where)\s+(?:[\w'’-]+\s+){0,3}(?:approval|review)\s+cards?\s+for\s+(?!(?:me|us|my|our|it|this|that|them|these|those|both|all|each|every|the\s+(?:agent|workflow|skill|automation|change|archive|step|action|save|setup|creation|activation)s?)\b))/gi;

const cardNotNeeded = /^\s+(?:(?:(?:is|are)\s+)?not|(?:is|are)n['’]t)\s+(?:needed|necessary|required)\b/i;
const refused = (part: string) => {
  const card = firstCard.exec(part);
  const lead = part.slice(0, card?.index);
  const count =
    (lead.match(refusals)?.length ?? 0) +
    (followedBy(lead, refusal, onlyAfter) ? 1 : 0) +
    (card && cardNotNeeded.test(part.slice(card.index + card[0].length)) ? 1 : 0);
  return count % 2 === 1;
};

const asksInClause = (text: string, ...patterns: RegExp[]) =>
  text
    .replace(buildDetail, ' ')
    .split(clauseBreak)
    .some(
      part =>
        patterns.some(pattern => pattern.test(part)) &&
        !cardAsTopic.test(part) &&
        !describesBuild(part) &&
        !refused(part),
    );

const asksForCard = (text: string) => asksInClause(withoutBuiltBehavior(instructions(text)), requestedCard, cardForMe);

const asksAboutEachStep = (sentence: string) =>
  asksInClause(sentence, separateCard, cardForMe) ||
  (/\b(?:each|every|individual)\b/i.test(sentence) && waitsForPerson(sentence));

export const asksForStepCards = (text: string) =>
  instructions(text)
    .split(/[.!?\n;]+/)
    .some(asksAboutEachStep);

const asksToSeeFirst = (text: string) => {
  const own = withoutBuiltBehavior(instructions(text));
  return (
    preview.test(own) ||
    refusesForNow(own, notChanging, /\byet\b/i) ||
    asksInClause(own, requestedCard) ||
    asksPersonToCheck(own) ||
    asksToDraftRows(own)
  );
};

export const asksToWait = (text: string) => waitsForPerson(text) || asksToSeeFirst(text);

const namesWholePlan =
  /\b(?:yet|draft|preview)\b|\b(?:show|see|review|approve|check)\s+(?:me\s+|us\s+)?(?:the|this|your)\s+(?:[\w-]+\s+){0,2}plan\b/i;
const startsWork = /\b(?:start|run|begin|execut)\w*\b/i;
const aboutStepsOnly = (part: string) =>
  asksAboutEachStep(part) && !namesWholePlan.test(part) && !followedBy(part, /\bbefore\b/i, startsWork);

const withoutStepRequests = (sentence: string) => {
  if (!asksAboutEachStep(sentence)) return sentence;
  const parts = sentence.split(/([,;]|\b(?:and|but|then|so)\b)/i);
  const kept = parts.filter(part => !aboutStepsOnly(part));
  if (kept.length < parts.length) return kept.join('');
  return aboutStepsOnly(sentence) ? '' : sentence;
};

export const asksToHoldPlan = (text: string) =>
  asksToWait(
    spoken(text)
      .split(/(?<=[.!?\n;])/)
      .map(withoutStepRequests)
      .join(''),
  );

export const asksForPreview = (text: string) => asksToWait(text) || asksForCard(text);

export const asksToHoldSend = (text: string) => {
  const own = instructions(text);
  return waitsForPerson(text) || holdSend.test(own) || refusesForNow(own, notSending, notNow) || draftsMessageOnly(own);
};

const holdChange = new RegExp(
  [
    String.raw`\b${negated}(?:run|execut|proceed|book|${changing})(?:e|ing)?(?:\s+${pronoun})?${clauseEnd}`,
    String.raw`\b(?:don['’]t|do\s+not|without)\s+(?:\w+\s+)?${changing}\s+${outwardThing}\b`,
    String.raw`\bhold\s+off(?=\s*(?:[.,;!?)]|$)|\s+(?:until|till|for\s+now)\b|\s+on\s+(?:it|this|that|them|${changing})\b)`,
    String.raw`(?:^|[.;!?\n]\s*|\bbut\s+)not\s+yet(?=\s*(?:[.,;!]|$))`,
  ].join('|'),
  'i',
);
const notChangingNow = new RegExp(String.raw`\b(?:don['’]t|do\s+not)\s+(?:\w+\s+)?${changing}\b`, 'i');
const justDraftMessage =
  /\b(?:just|only)\s+(?=draft\s+(?:me\s+)?(?:an?|the)\s+(?:[\w-]+\s+){0,3}(?:e-?mail|reply|message|response)\b)/gi;

const holdsOnlySend = new RegExp(
  String.raw`\b${negated}send(?:ing)?(?:\s+(?:it|this|that|them|(?:the|this|that)\s+(?:e-?mail|reply|message|response|draft)))?(?:\s+(?:until|till|before|unless|without)\s+(?:I|you\s+(?:hear|have|get)|my|me)\b(?:(?!\b(?:sav|creat|draft|chang|updat|writ|add|prepar)\w*)[^.!?;,\n])*)(?=[.!?;,\n]|$)`,
  'gi',
);

export const withoutDraftOnlyMessage = (text: string) => text.replace(justDraftMessage, '').replace(holdsOnlySend, '');

export const asksToHoldChange = (text: string) => {
  const own = instructions(text);
  return (
    asksToWait(withoutDraftOnlyMessage(text)) || holdChange.test(own) || refusesForNow(own, notChangingNow, notNow)
  );
};

const onEnd = String.raw`(?=\s*(?:[,:)]|$)|\s+(?:now|please|again|and|for|so|then|today|too|with|immediately)\b)`;
const switchOn = new RegExp(
  String.raw`\b(?:activate|enable|publish|(?:turn|switch)\s+(?:on|(?:(?!(?:off|on|to|from)\b)[\w'’-]+\s+){1,4}on${onEnd}))\b`,
  'i',
);
const notYetAsked =
  /n['’]t\b|['’]ll\b|\b(?:not|never|cannot|without|will|when|whenever|once|before|after|until|till|if|unless|whether|how|should|did|does|ready|later)\b/i;
const switchOnDeferred =
  /^(?:(?!\band\b).)*\b(?:when|whenever|once|after|until|till|if|unless|later|tomorrow|myself)\b/i;
export const asksToSwitchOn = (text: string) =>
  instructions(text)
    .split(/[.!?;\n]|\bbut\b/i)
    .some(sentence => {
      const request = switchOn.exec(sentence);
      return (
        !!request &&
        !notYetAsked.test(sentence.slice(0, request.index)) &&
        !switchOnDeferred.test(sentence.slice(request.index + request[0].length))
      );
    });

export const asksToKeepInactive = (text: string) => inactive.test(instructions(text));

const wordEdge = String.raw`(?<![\p{L}\p{N}_])`;
const nameLead = String.raw`(?:(?:the|my|our|this)\s+)?(?:(?:saved\s+)?agent\s+(?:(?:named|called)\s+)?)?["'“‘]?`;
const nameEnd = String.raw`["'”’]?(?:\s+agent)?(?![\p{L}\p{N}_])`;
const thisAgent = 'this agent';
const otherAgent = '\uE000';

export function withAgentNames(text: string, names: readonly string[], others: readonly string[] = []) {
  const own = new Set(names.map(name => name.trim().toLowerCase()).filter(Boolean));
  const known = [...new Set([...own, ...others.map(name => name.trim().toLowerCase()).filter(Boolean)])].sort(
    (left, right) => right.length - left.length,
  );
  if (!known.length) return text;
  const pattern = known.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')).join('|');
  return text.replace(new RegExp(`${wordEdge}${nameLead}(${pattern})${nameEnd}`, 'giu'), (_match, name: string) =>
    own.has(name.toLowerCase().replace(/\s+/g, ' ')) ? thisAgent : otherAgent,
  );
}

const activationTarget = String.raw`(?:both\s+)?(?:(?:it|this|(?:this|the)\s+agent|${otherAgent})(?:\s*(?:,\s*(?:and\s+)?|and\s+|&\s*))?)+?`;
const activationRequest = new RegExp(
  String.raw`^(.*?)\b(?:(?:activate|enable|(?:turn|switch)\s+on)\s+(${activationTarget})|(?:turn|switch)\s+(${activationTarget})\s+on|make\s+(${activationTarget})\s+active)(?:\s*,?\s*(?:please|now|right\s+away|for\s+me|too|as\s+well|thanks|thank\s+you))*\s*$`,
  'i',
);
const politeLead =
  /^(?:(?:yes|yeah|yep|ok(?:ay)?|sure|great|perfect|good|looks\s+good|lgtm|thanks|hi|hey|bud|now|please|just|also|and|then|so|go\s+ahead\s+and|you\s+can|(?:can|could|would|will)\s+you|let['’]?s|I(?:['’]d\s+like|\s+want|\s+need)\s+you\s+to)[\s,]*)*$/i;
const conditionWords = String.raw`(?:if|when(?:ever)?|once|after|before|unless|until|till|while|assuming|suppos(?:e|ing)|provid(?:ed|ing)|given|depending|pending|contingent|subject\s+to|(?:as|so)\s+(?:long|soon)|in\s+(?:case|the\s+event)|on\s+(?:the\s+)?condition|the\s+(?:moment|minute|second|instant))`;
const uncertainLead = new RegExp(
  String.raw`\b(?:${conditionWords}|not|never|no|without|or|maybe|perhaps|instead|only|can|could|should|must|will|would|may|might|says?|tells?|asks?|people|users?|they|who|which|that)\b|n['’]t\b`,
  'i',
);
const conditionAfter = new RegExp(String.raw`^(?:(?:but|and|so|just|even)\s+)*(?:only|${conditionWords})\b`, 'i');

const singleQuoted = String.raw`(?<![\p{L}\p{N}_'’])['‘](?=\S)(?:[^'’]|['’](?=[\p{L}\p{N}]))*['’](?![\p{L}\p{N}_])`;
const anyQuoted = new RegExp(String.raw`"[^"]*"|“[^”]*”|«[^»]*»|\x60[^\x60]*\x60|${singleQuoted}`, 'gu');
const unclosedQuote = /["“”«»`‘]|(?<![\p{L}\p{N}_'’])'(?=\S)/u;
const dictated = /:(?=\s)(?:(?!\n\s*\n)[\s\S])*/g;

const otherKind = String.raw`(?:agents?|workflows?|automations?|apps?|bots?|skills?|tables?|routines?|integrations?|connections?|other|to)\b`;
const agentItself = String.raw`(?:it|this|(?:this|the)\s+agent)`;
const agentPart = String.raw`(?:instructions?|prompt|description|name|title|greeting|reply|summary|tone|wording|schedule|model|tools?|examples?|changes?|edits?)`;
const describing = String.raw`(?:(?!${otherKind})[\w-]+\s+)`;
const editTarget = String.raw`(?:(?:${agentItself}['’]s|its|the|this|that|these|those|my|all)\s+${describing}{0,2}${agentPart}|${agentItself})`;
const degree = String.raw`(?:(?:a\s+(?:bit|little)|much|even|slightly|very)\s+)?`;
const style = String.raw`(?:(?:more|less)\s+[\w-]+|shorter|longer|briefer|clearer|simpler|friendlier|warmer|nicer|kinder|better|tighter|cleaner|softer|stricter|short|brief|concise|clear|simple|friendly|formal|casual|polite)`;
const editVerb = String.raw`(?:update|change|edit|fix|improve|shorten|simplify|tidy|trim|rewrite|revise|polish|save|apply|set|rename|make|add|remove|attach)`;
const agentEdit = new RegExp(
  String.raw`^(?:(?:please|also|now|first|just)\s+)*(?:${[
    String.raw`(?:update|change|edit|fix|improve|shorten|simplify|tidy|trim|rewrite|revise|polish|save|apply|set|rename)\s+${editTarget}(?:\s+to\s+(?:be|sound)\s+${degree}(?:${style}|[\w-]+)|\s+to\s+_)?`,
    String.raw`(?:change|set|update)\s+${editTarget.replace(agentPart, '(?:name|title|tone|schedule|model)')}\s+to\s+[\w-]+`,
    String.raw`rename\s+${agentItself}\s+to\s+[\w-]+`,
    String.raw`make\s+${editTarget}\s+${degree}${style}(?:\s+and\s+${style})*`,
    String.raw`(?:add|remove|attach)\s+${describing}{0,5}${agentPart}(?:\s+(?:to|from)\s+${editTarget})?`,
  ].join('|')})(?:\s+(?:please|now|first|for\s+me))*$`,
  'i',
);
const agentContentEdit = new RegExp(
  String.raw`^(?:(?:please|also|now|first|just)\s+)*(?:update|change|edit|improve|rewrite|revise)\s+${agentItself}\s+to\s+(?:use|include|have|cover|mention|skip|focus\s+on)\s+(?:(?!to\b)[\w'’-]+\s*)+$`,
  'i',
);
const approval =
  /^(?:(?:it|this|that|everything|(?:the|its)\s+[\w-]+)\s+(?:looks?|is|are)|(?:it|that)['’]s|looks)\s+(?:all\s+)?(?:good|great|right|fine|correct|perfect|ready)(?:\s+to\s+me)?$/i;
const leadBreak = new RegExp(
  String.raw`\s*(?:[,;]\s*(?:and\s+)?(?:then\s+)?|\b(?:and\s+)?then\s+|\band\s+(?=(?:(?:please|also)\s+)?${editVerb}\b))`,
  'i',
);
const leadEnd = /\s*(?:([,;])\s*(?:and\s+)?(?:then\s+)?|\band\s+(then\s+)?|\bthen\s+)(?:please\s+)?$/i;

function followsAgentEdits(lead: string) {
  const joined = leadEnd.exec(lead);
  if (!joined || uncertainLead.test(lead)) return false;
  const separated = !/^\s*and\s+(?:please\s+)?$/i.test(joined[0]);
  const clauses = lead.slice(0, joined.index).split(leadBreak);
  return clauses.every((part, index) => {
    const text = part.trim();
    return (
      politeLead.test(text) ||
      approval.test(text) ||
      agentEdit.test(text) ||
      ((separated || index < clauses.length - 1) && agentContentEdit.test(text))
    );
  });
}

const withdrawn = /\b(?:not\s+(?:yet|now)|hold\s+off|wait|never\s*mind|cancel)\b/i;

function withoutQuotedText(text: string, names: readonly string[]) {
  const known = new Set(names.map(name => name.trim().toLowerCase().replace(/\s+/g, ' ')));
  return text.replace(anyQuoted, quote => {
    const content = quote.slice(1, -1).trim();
    return known.has(content.toLowerCase().replace(/\s+/g, ' ')) ? content : ' _ ';
  });
}

export function asksToActivateAgent(text: string, names: readonly string[], others: readonly string[]) {
  const said = withAgentNames(text, names, others);
  if (asksToKeepInactive(said) || asksForPreview(said) || withdrawn.test(spoken(said))) return false;
  const own = withoutQuotedText(text, [...names, ...others]);
  if (unclosedQuote.test(own)) return false;
  const named = withAgentNames(own, names, others);
  const mentionsOther = said.includes(otherAgent);
  const sentences = [...named.replace(dictated, ' _ ').matchAll(/([^.!?\n]*)([.!?\n]|$)/g)]
    .map(([, sentence = '', end = '']) => ({ sentence: sentence.trim(), end }))
    .filter(({ sentence, end }) => sentence || (end && end !== '\n'));
  let before = '';
  return sentences.some(({ sentence, end }, index) => {
    const earlier = before;
    before = end === '\n' ? `${before}${sentence}, ` : '';
    const match = activationRequest.exec(sentence);
    if (!match || conditionAfter.test(sentences[index + 1]?.sentence ?? '')) return false;
    const lead = `${earlier}${match[1] ?? ''}`;
    const target = match[2] ?? match[3] ?? match[4] ?? '';
    if (!/\b(?:it|this|the\s+agent)\b/i.test(target)) return false;
    if (mentionsOther && !target.toLowerCase().includes(thisAgent)) return false;
    if (politeLead.test(lead.trim())) {
      const answersQuestion = sentences[index - 1]?.end === '?' && /\b(?:then|so|and)\b/i.test(lead);
      return !answersQuestion && (end !== '?' || /\byou\b/i.test(lead));
    }
    return end !== '?' && followsAgentEdits(lead);
  });
}

export function asksToEditAgent(text: string, names: readonly string[], others: readonly string[]) {
  return withAgentNames(withoutQuotedText(text, [...names, ...others]), names, others)
    .split(/[.!?\n]/)
    .some(sentence =>
      (activationRequest.exec(sentence.trim())?.[1] ?? sentence)
        .replace(leadEnd, '')
        .split(leadBreak)
        .some(part => agentEdit.test(part.trim()) || agentContentEdit.test(part.trim())),
    );
}
