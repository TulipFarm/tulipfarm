export type AssistantPerson = {
  name?: string | null | undefined;
  workspaceName?: string | null | undefined;
  takenNames?: readonly string[] | undefined;
};

const firstName = ({ name }: AssistantPerson) => {
  const first = name?.trim().split(/\s+/)[0];
  return first && !first.includes('@') ? first : null;
};

export const nameQuestion =
  'Quick question: would you like to give me a new name? I’m Bud for now, and you can change it anytime.';
export const nameWelcomeQuestion = 'I’m your personal assistant, so what would you like to call me?';
export function nameGreeting(person: AssistantPerson) {
  const first = firstName(person);
  return `Hey${first ? ` ${first}` : ''}, I’m your personal assistant${person.workspaceName ? ` in ${person.workspaceName}` : ''}. What would you like to call me? You can change it anytime.`;
}
export function nameConfirmed(name: string, person: AssistantPerson, working: boolean) {
  if (working) return `${name} it is! I’ll go by that from now on.`;
  const first = firstName(person);
  return `${name} it is! Nice to meet you${first ? `, ${first}` : ''}. What would you like to get done?`;
}
export const nameSkipped = (working: boolean) =>
  working
    ? 'No problem, I’ll stay Bud. You can rename me anytime.'
    : 'No problem, I’ll go by Bud for now. What would you like to get done?';
