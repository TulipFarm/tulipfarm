import { parseKnowledgeDocument as parseSharedDocument } from '../parser.ts';

export function parseKnowledgeDocument(...[input, ...rest]: Parameters<typeof parseSharedDocument>) {
  return parseSharedDocument({ ...input, rawTextFallback: true }, ...rest);
}
