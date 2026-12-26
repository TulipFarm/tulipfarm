const separator = '\u001f';
const limit = 2000;

export function toolNarration(said: string, step = ''): string {
  return `${said.replaceAll(separator, ' ').slice(0, limit - step.length - separator.length)}${separator}${step}`;
}

export function readToolNarration(stored: string | null | undefined): {
  said: string | null;
  narration: string | null;
} {
  const at = stored?.indexOf(separator) ?? -1;
  if (!stored || at < 0) return { said: null, narration: stored || null };
  return { said: stored.slice(0, at) || null, narration: stored.slice(at + separator.length) || null };
}
