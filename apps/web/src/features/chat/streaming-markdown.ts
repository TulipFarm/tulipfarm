export function withoutOpenLink(markdown: string) {
  const line = markdown.slice(markdown.lastIndexOf('\n') + 1);
  if ((markdown.split('```').length - 1) % 2 || (line.split('`').length - 1) % 2) return markdown;
  return markdown.replace(/\[([^[\]\n]*)(?:\](?:\([^)\n]*)?)?$/, '$1');
}
