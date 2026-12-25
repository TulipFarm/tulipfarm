/* oxlint-disable tulipfarm/product-copy -- Patterns that match questions the model writes, not application copy. */
const which = String.raw`(?:which|what)(?:\s+one)?(?:\s+of\s+(?:these|those|the|your)(?:\s+(?:two|three|\d))?\s+teams|\s+teams?)?`;
const agent = String.raw`(?:it|(?:the|this|your)\s+(?:[^?,;.]{1,80}?\s+)?agent)`;
const agents = String.raw`(?:its|the|(?:the|this|your)\s+(?:[^?,;.]{1,80}?\s+)?agent['’]s)`;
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
const agentWord = /\b(?:agent|its?)\b/i;
const aboutAccess =
  /\b(?:provides?|suppl(?:y|ies)|gives?|grants?|have|has|offers?|carr(?:y|ies)|allows?)\b.*\b(?:access|read(?:[- ]only)?|rights|permissions?)\b|\benroll?/i;
const listedNames = /(?:,|\band\b|\bor\b)(?!\s*(?:and |or )?(?:the )?["“'‘`_\p{Lu}\d])/u;
const longestQuestion = 2_000;

const sentences = (text: string) => text.split(/[.!:]\s+|\n+/).filter(part => part.trim());
const tableName = (text: string) =>
  text
    .trim()
    .replace(/^the\s+/i, '')
    .replace(/\s+tables?$/i, '')
    .replace(/^["“'‘`]|["”'’`]$/g, '');

function namedTables(text: string) {
  const whole = tableName(text);
  const parts = whole
    .split(/,\s*(?:and\s+|or\s+)?|\s+(?:and|or)\s+/)
    .map(tableName)
    .filter(Boolean);
  return parts.length > 1 ? [whole, ...parts] : [whole];
}

export function accessTeamQuestion(prompt: string): { explicit: boolean; target?: string[] } | undefined {
  if (prompt.length > longestQuestion) return;
  const parts = prompt
    .replace(/\*\*/g, '')
    .replace(/\s+Choose one: .+$/is, '')
    .trim()
    .split('?');
  if (parts.length > 2) return;
  const asked = sentences((parts[0] ?? '').replace(/\.\s*$/, ''));
  const question = asked.at(-1)?.trim() ?? '';
  for (const pattern of accessQuestions) {
    const match = pattern.exec(question);
    if (!match) continue;
    const about = match.groups?.['target'];
    if (!about) return { explicit: true };
    if (listedNames.test(about)) return;
    const namesAgent = agentWord.test(question.replace(about, '')) || agentWord.test(about);
    return namesAgent ? { explicit: true } : { explicit: true, target: namedTables(about) };
  }
  const before = asked.at(-2);
  const after = sentences(parts[1] ?? '');
  if (
    ownTeamQuestion.test(question) &&
    (!before || aboutAccess.test(before)) &&
    after.every(part => aboutAccess.test(part))
  )
    return { explicit: false };
  return;
}
