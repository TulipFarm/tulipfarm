/* oxlint-disable tulipfarm/product-copy -- Patterns that match questions the model writes, not application copy. */
const which = String.raw`(?:which|what)(?:\s+one)?(?:\s+of\s+(?:these|those|the|your)(?:\s+(?:two|three|\d))?\s+teams|\s+teams?)?`;
const agent = String.raw`(?:it|(?:the|this|your)\s+(?:[^?,;.]{1,80}?\s+)?agent)`;
const agents = String.raw`(?:its|the|(?:the|this|your)\s+(?:[^?,;.]{1,80}?\s+)?agent['’]s)`;
const access = String.raw`(?:(?:table|row|data|full|read(?:[- ]only)?)\s+){0,2}access`;
const target = String.raw`(?:\s+(?:to|for|on)\s+(?<target>[^?;]{1,200}))?`;
const supply = String.raw`(?:provide|supply|give|grant)`;
const enroll = String.raw`(?:in|through|under|with|to|into)`;

const accessQuestions = [
  `${which}\\s+(?:should|can|could|will|would)\\s+${supply}\\s+(?:(?:${agents}|${agent})\\s+)?${access}${target}`,
  `${which}\\s+should\\s+${agent}\\s+use\\s+for\\s+(?:${agents}\\s+)?${access}${target}`,
  `${which}\\s+should\\s+${agent}\\s+(?:be\\s+enrolled|enroll)\\s+${enroll}`,
  `${which}\\s+should\\s+(?:I|we)\\s+(?:enroll|add)\\s+${agent}\\s+${enroll}`,
  `${which}\\s+should\\s+(?:I|we)\\s+use\\s+for\\s+${agents}\\s+${access}${target}`,
  `${which}\\s+should\\s+${agents}\\s+${access}\\s+(?:come|be\\s+provided)\\s+(?:from|through|by)`,
  `${which}\\s+should\\s+${agent}\\s+get\\s+(?:its\\s+)?${access}\\s+(?:from|through)`,
  `which\\s+team['’]s\\s+${access}\\s+should\\s+${agent}\\s+use`,
  `(?:choose|pick|select)\\s+(?:the|a|which)\\s+team\\s+(?:(?:that|which)\\s+)?should\\s+${supply}\\s+(?:${agents}\\s+)?${access}${target}`,
].map(source => new RegExp(`^${source}$`, 'i'));

const ownTeamQuestion = new RegExp(
  `^(?:which\\s+(?:team|one)|${which}\\s+should\\s+${agent}\\s+use|${which}\\s+should\\s+own\\s+${agent})$`,
  'i',
);
const accessPreamble = new RegExp(`\\b(?:${supply}|have|has|offer)\\b[^.?!]{0,60}\\baccess\\b|\\benroll?`, 'i');
const listedNames = /(?:,|\band\b|\bor\b)(?!\s*(?:and |or )?(?:the )?["“'‘`_\p{Lu}\d])/u;
const longestQuestion = 2_000;

export function asksForAccessTeam(prompt: string, onlyAccess = false) {
  if (prompt.length > longestQuestion) return false;
  const text = prompt
    .replace(/\*\*/g, '')
    .replace(/\s+Choose one: .+$/is, '')
    .trim();
  const parts = text.split('?');
  if (parts.length > 2) return false;
  const asked = (parts[0] ?? '').trim().replace(/\.$/, '');
  const start = Math.max(...['. ', '! ', ': ', '\n'].map(mark => asked.lastIndexOf(mark) + 1));
  const question = asked.slice(start).trim();
  for (const pattern of accessQuestions) {
    const match = pattern.exec(question);
    if (match) return !listedNames.test(match.groups?.['target'] ?? '');
  }
  const before = asked.slice(0, start).trim();
  return !onlyAccess && ownTeamQuestion.test(question) && (!before || accessPreamble.test(before));
}
