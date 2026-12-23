/* oxlint-disable tulipfarm/product-copy -- Patterns that match what people type, not application copy. */
const quoted = /"[^"\n]*"|“[^”\n]*”|«[^»\n]*»|`[^`\n]*`/g;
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
const instructions = (text: string) => spoken(text).replace(afterColon, ' ').replace(reported, ' ');

const negated = String.raw`(?:don['’]t|do\s+not|never|without)\s+(?:(?:actually|just|even|automatically|ever)\s+)?`;
const clauseEnd = String.raw`(?=\s*(?:[.,;!?)]|$)|\s+(?:yet|until|till|before|unless|without|but|and|or|for\s+now|right\s+now|just|to|on|in)\b)`;
const pronoun = String.raw`(?:it|this|that|them|these|those|anything)`;

export const withoutBuiltBehavior = (text: string) => (builtKind.test(text) ? text.replace(builtBehavior, ' ') : text);
const beforeActing = String.raw`(?:first(?=\s*(?:[.,;:!?)]|$)|\s+(?:and|then|before|so|please)\b)|before(?=\s*(?:[.,;:!?)]|$)|\s+(?:you|it|that|this|they|we|any\w*|\w+ing)\b))`;

const waitForPerson = new RegExp(
  [
    String.raw`\b(?:let\s+(?:me|us)\s+(?:see|review|check|read|look|approve|confirm)|(?:wait|hold)\s+for\s+(?:me|my)|(?:check|confirm)\s+with\s+(?:me|us)|ask\s+(?:me|us)\s+(?:first|before)|for\s+(?:my|our)\s+(?:review|approval|confirmation))\b`,
    String.raw`\b(?:show|send|give|tell)\s+(?:me|us|it\s+to\s+me)\b[^.!?\n]*\b${beforeActing}`,
    String.raw`\bI(?:['’]d|\s+would)?\s+(?:want|need|like|have)\s+to\s+(?:see|review|check|read|look|approve|confirm)\b[^.!?\n]*\b${beforeActing}`,
    String.raw`\b(?:draft|preview)\s+only\b|\b(?:just|only)\s+(?:a\s+)?(?:draft|preview|proposal)\b`,
  ].join('|'),
  'i',
);

const preview = new RegExp(
  [
    String.raw`(?:^|[.!?\n]\s*)(?:please\s+)?(?:preview|dry[\s-]run)\b`,
    String.raw`\bpreview\s+(?:${pronoun}|first|before)\b|\b(?:show|give|see|want|need)\s+(?:me\s+)?(?:a|the)\s+preview\b`,
    String.raw`\b(?:do|as|with)\s+a\s+dry[\s-]run\b|\bdry[\s-]run\s+(?:it|this|first|only)\b|\bwould\s+look\s+like\b|\breview\s+card\b`,
    String.raw`\b${negated}(?:sav|creat|publish|apply|commit|persist|add|insert)(?:e|ing)?\s+${pronoun}${clauseEnd}`,
    String.raw`\b(?:don['’]t|do\s+not)\s+(?:save|create|publish|apply|commit|persist)(?=\s*(?:[.,;!]|$)|\s+yet\b)`,
    String.raw`\b(?:don['’]t|do\s+not)\s+(?:save|create|publish|apply|commit|persist|add|insert|update|change|delete|build|make)\b[^.!?\n,]*\byet\b`,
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
    String.raw`\b(?:don['’]t|do\s+not)\s+(?:\w+\s+)?(?:${outward}|${changing})\b[^.!?\n,]*\b(?:yet|for\s+now|right\s+now)\b`,
    String.raw`(?:^|[.,;!?\n]\s*|\b(?:but|and|so|please)\s+)(?:please\s+)?(?:don['’]t|do\s+not)\s+${outward}\b(?!\s+(?:any\s+)?(?:duplicates?|copies)\b)`,
    String.raw`\b(?:don['’]t|do\s+not|without)\s+(?:\w+\s+)?${changing}\s+${outwardThing}\b`,
    String.raw`\b(?:just|only)\s+(?:write|prepare|compose)\b|\bsav(?:e|ing)\s+(?:(?:it|this|that|the\s+\w+)\s+)?(?:as|to|in)\s+(?:(?:a|my|the)\s+)?drafts?\b`,
    String.raw`\bdraft\s+(?:me\s+)?(?:an?|the)\s+(?:[\w-]+\s+){0,3}(?:e-?mail|reply|message|response)\b(?![\s\S]*\b(?:send|deliver|post\s+(?:it|this|that|them)|and\s+(?:post|publish|share))\b)`,
    String.raw`\bbefore\s+you\s+(?:send|post|publish|submit|merge)\b`,
    String.raw`\bI(?:['’]ll|\s+will)\s+(?:send|post|merge|submit|publish|share)(?:\s+(?:${pronoun}|the\s+(?:e-?mail|message|reply)))?(?=\s*(?:[.,;!]|$)|\s+(?:myself|later|tomorrow|when|once|after|from)\b)`,
    String.raw`\bhold\s+off(?:\s+(?:on\s+)?(?:\w+ing\s+)?(?:it|this|that|them|\w+ing))?(?=\s*(?:[.,;!?)]|$)|\s+(?:until|till|for\s+now)\b)`,
    String.raw`(?:^|[.,;!?\n]\s*|\bbut\s+)not\s+yet(?=\s*(?:[.,;!]|$))`,
  ].join('|'),
  'i',
);

export const conditionalApprovalPhrase =
  /\b(?:(?:after|once|until|till|unless|when|if|pending|await(?:ing)?|subject\s+to|(?<!(?:n['’]t|not|no|never)\s+)(?:needs?|requires?|get))\s+my\s+(?:approv|confirm|permission|review|sign[\s-]?off|go[\s-]?ahead|ok)|(?:after|once|until|till|unless|when|if)\s+I(?:['’]ve|\s+have)?\s+(?:approv|confirm|review|check|ok|sign|say))\w*/i;

const automation = String.raw`(?:the|this)\s+(?:agent|workflow|automation)`;
const inactive = new RegExp(
  [
    String.raw`\b(?:don['’]t|do\s+not|never|without|not)\s+(?:be\s+|yet\s+)?(?:activat(?:e|ed|ing|ion)|enabl(?:e|ed|ing)|start(?:ed|ing)?|turn(?:ed|ing)?\s+(?:(?:it|this|${automation})\s+)?on)(?:\s+(?:it|this|that|them|${automation}))?${clauseEnd}`,
    String.raw`\b(?:leave|leaving|keep|keeping|create|save|make)\s+(?:it|this|${automation})\s+(?:inactive|disabled|off|paused|as\s+a\s+draft)\b`,
    String.raw`(?<!\b(?:that|which|who)\s+)\b(?:stay|keep|leave|save)\s+(?:inactive|disabled|off)\b`,
    String.raw`\b(?:create|make|build|add|save|set\s+up)\s+(?:me\s+)?(?:an?\s+|the\s+)?(?:new\s+)?(?:inactive|disabled|paused)\s+(?:\w+\s+)?(?:agent|workflow|automation)\b`,
    String.raw`\b(?:agent|workflow|automation)\s+as\s+a\s+draft\b|\bdraft\s+only\b`,
    String.raw`\bI(?:['’]ll|\s+will)\s+(?:activate|enable|start\s+it|turn\s+(?:it\s+)?on)\b`,
  ].join('|'),
  'i',
);

const waitsForPerson = (text: string) => {
  const own = withoutBuiltBehavior(spoken(text));
  return (
    waitForPerson.test(own) ||
    conditionalApprovalPhrase.test(
      own
        .replace(checkedInOrOut, ' ')
        .replace(labelledContent, content => content.replace(conditionOnSomethingElse, ' ')),
    )
  );
};

export const asksForPreview = (text: string) =>
  waitsForPerson(text) || preview.test(withoutBuiltBehavior(instructions(text)));

export const asksToHoldSend = (text: string) => waitsForPerson(text) || holdSend.test(instructions(text));

export const asksToKeepInactive = (text: string) => inactive.test(instructions(text));

const wordEdge = String.raw`(?<![\p{L}\p{N}_])`;
const nameLead = String.raw`(?:(?:the|my|our|this)\s+)?["'“‘]?`;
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
const joinedLead = /(?:,|;|\band|\bthen)\s*(?:please\s+)?$/i;
const uncertainLead =
  /\b(?:not|never|no|without|unless|if|or|maybe|instead|when|once|until|till|before|after|can|could|should|must|will|would|may|might|says?|tells?|asks?|ask|people|users?|they)\b|n['’]t\b/i;
const withdrawn = /\b(?:not\s+(?:yet|now)|hold\s+off|wait|never\s*mind|cancel)\b/i;

export function asksToActivateAgent(text: string, names: readonly string[], others: readonly string[]) {
  const named = withAgentNames(text, names, others);
  if (asksToKeepInactive(named) || asksForPreview(named) || withdrawn.test(spoken(named))) return false;
  const mentionsOther = named.includes(otherAgent);
  return [...instructions(named).matchAll(/([^.!?\n]+)([.!?\n]|$)/g)].some(([, sentence = '', end]) => {
    const match = activationRequest.exec(sentence.trim());
    if (!match) return false;
    const lead = match[1] ?? '';
    const target = match[2] ?? match[3] ?? match[4] ?? '';
    if (!/\b(?:it|this|the\s+agent)\b/i.test(target)) return false;
    if (mentionsOther && !target.toLowerCase().includes(thisAgent)) return false;
    if (politeLead.test(lead.trim())) return end !== '?' || /\byou\b/i.test(lead);
    return end !== '?' && joinedLead.test(lead) && !uncertainLead.test(lead);
  });
}
