/* oxlint-disable tulipfarm/product-copy -- Patterns that match questions the model writes, not application copy. */
const which = String.raw`(?:which|what)(?:\s+one)?(?:\s+of\s+(?:these|those|the|your)(?:\s+(?:two|three|\d))?\s+teams|\s+teams?)?`;
const agentName = String.raw`(?:the|this|your)\s+(?:(?!(?:an?|the|this|that|these|those|your|my|our|who|whom|which|whose)\s)[^\s?,;.]{1,40}\s+){0,6}agent`;
const agent = String.raw`(?:it|${agentName})`;
const agents = String.raw`(?:its|the|${agentName}['’]s)`;
const access = String.raw`(?:(?:table|row|data|full|read(?:[- ]only)?)\s+){0,2}access`;
const target = String.raw`(?:\s+(?:to|for|on)\s+(?<target>[^?;]{1,200}))?`;
const supply = String.raw`(?:provide|supply|give|grant)`;
const enroll = String.raw`(?:in|through|under|with|to|into)`;
const wanted = String.raw`(?:should\s+${agent}|(?:do|would)\s+you\s+(?:want|like)\s+${agent}\s+to)`;

const accessQuestions = [
  `${which}\\s+(?:should|can|could|will|would)\\s+${supply}\\s+(?:(?:${agents}|${agent})\\s+)?${access}${target}`,
  `${which}\\s+${wanted}\\s+use\\s+for\\s+(?:${agents}\\s+)?${access}${target}`,
  `${which}\\s+${wanted}\\s+use\\s+to\\s+(?:read|access)\\s+(?<target>[^?;]{1,200})`,
  `${which}\\s+${wanted}\\s+(?:be\\s+enrolled|enroll)\\s+${enroll}`,
  `${which}\\s+should\\s+(?:I|we)\\s+(?:enroll|add)\\s+${agent}\\s+${enroll}`,
  `${which}\\s+should\\s+(?:I|we)\\s+use\\s+for\\s+${agents}\\s+${access}${target}`,
  `${which}\\s+should\\s+${agents}\\s+${access}(?:\\s+(?:to|for|on)\\s+(?<target>[^?;]{1,200}?))?\\s+(?:come|be\\s+provided)\\s+(?:from|through|by)`,
  `${which}\\s+should\\s+${agent}\\s+get\\s+(?:its\\s+)?${access}\\s+(?:from|through)`,
  `which\\s+team['’]s\\s+${access}\\s+should\\s+${agent}\\s+use`,
  `(?:choose|pick|select)\\s+(?:the|a|which)\\s+team\\s+(?:(?:that|which)\\s+)?should\\s+${supply}\\s+(?:${agents}\\s+)?${access}${target}`,
].map(source => new RegExp(`^${source}$`, 'i'));

const ownTeamQuestion = new RegExp(
  `^(?:which\\s+(?:team|one)|${which}\\s+${wanted}\\s+use|${which}\\s+should\\s+own\\s+${agent})$`,
  'i',
);
const right = String.raw`(?:(?:table|row|data|full|broader|wider|read(?:[- ]only)?)\s+){0,2}(?:access|rights|permissions?)`;
const reach = String.raw`(?:${right}|read(?:[- ]only)?)`;
const covering = String.raw`(?:\s+(?:to|for|on)\s+(?<target>[^?;,]{1,200}))?`;
const supplies = String.raw`(?:provides?|suppl(?:y|ies)|gives?|grants?|has|have|offers?|carr(?:y|ies)|allows?)`;
const named = String.raw`(?:the\s+)?[\p{Lu}_][\p{L}\p{N}_&'’-]*(?:\s+[\p{Lu}\p{N}&][\p{L}\p{N}_&'’-]*){0,4}(?:\s+team)?`;
const best = String.raw`(?:\s*,?\s+(?:so|and)\s+(?:it|that)\s+(?:fits|suits)(?:\s+(?:an?|the|this|your))?(?:\s+(?:read[- ]only|reports?))?(?:\s+agent)?\s+best)?`;

const accessStatements = [
  new RegExp(
    `^(?:two|three|four|five|several|both|these|those|\\d{1,3}|more\\s+than\\s+one)(?:\\s+of\\s+your)?\\s+teams?\\s+(?:(?:can|could)\\s+)?${supplies}\\s+(?:${agent}\\s+|${agents}\\s+)?${reach}${covering}$`,
    'i',
  ),
  new RegExp(`^${named}\\s+(?:only\\s+)?${supplies}\\s+(?:only\\s+)?${reach}${covering}${best}$`, 'u'),
  new RegExp(`^${named}\\s+is\\s+(?:recommended|(?:the\\s+)?best(?:\\s+fit)?)$`, 'u'),
  new RegExp(`^I\\s+(?:recommend|suggest)\\s+${named}$`, 'u'),
  /^(?:please\s+)?(?:pick|choose|select)\s+(?:one|a\s+team)(?:\s+below)?$/i,
  /^no\s+(?:agent|review\s+card|agent\s+or\s+review\s+card)\s+has\s+been\s+(?:created|saved)(?:\s+yet)?$/i,
];
const listedNames = /(?:,|\band\b|\bor\b)(?!\s*(?:and |or )?(?:the )?["“'‘`_\p{Lu}\d])/u;
const longestQuestion = 2_000;

const sentences = (text: string) =>
  text
    .split(/[.!:;]\s+|\n+/)
    .map(part => part.trim().replace(/[.!]$/, ''))
    .filter(Boolean);
const tableName = (text: string) =>
  text
    .trim()
    .replace(/^the\s+/i, '')
    .replace(/\s+tables?$/i, '')
    .replace(/^["“'‘`]|["”'’`]$/g, '');

const unnamed = /^(?:(?:the|this|that|these|those|your)\s+)?(?:agent|tables?|data|rows|it)$/i;
const agentWord = /\b(?:agent|its?)\b/i;
const theAgent = /^(?:the|this|your)\s+agent$/i;

function namedTables(text: string | undefined) {
  if (!text || unnamed.test(text.trim())) return [];
  const whole = tableName(text);
  const parts = whole
    .split(/,\s*(?:and\s+|or\s+)?|\s+(?:and|or)\s+/)
    .map(tableName)
    .filter(Boolean);
  return [parts.length > 1 ? [whole, ...parts] : [whole]];
}

export function accessTeamQuestion(prompt: string): { explicit: boolean; targets: string[][] } | undefined {
  if (prompt.length > longestQuestion) return;
  const parts = prompt
    .replace(/\*\*/g, '')
    .replace(/\s+Choose one: .+$/is, '')
    .trim()
    .split('?');
  if (parts.length > 2) return;
  const asked = sentences(parts[0] ?? '');
  const question = asked.pop() ?? '';
  const targets: string[][] = [];
  const match = accessQuestions.map(pattern => pattern.exec(question)).find(Boolean);
  if (match) {
    const target = match.groups?.['target']?.trim() ?? '';
    if (listedNames.test(target)) return;
    targets.push(...namedTables(target));
    if (agentWord.test(question.replace(target, '')) || theAgent.test(target)) return { explicit: true, targets };
  } else if (!ownTeamQuestion.test(question)) return;
  for (const statement of [...asked, ...sentences(parts[1] ?? '')]) {
    const shape = accessStatements.map(pattern => pattern.exec(statement)).find(Boolean);
    if (!shape) return;
    targets.push(...namedTables(shape.groups?.['target']));
  }
  return { explicit: match !== undefined, targets };
}
