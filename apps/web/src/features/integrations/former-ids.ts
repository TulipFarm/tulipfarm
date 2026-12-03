const formerIds: Record<string, string> = { 'github-personal': 'github' };
export const currentIntegrationId = (id: string) => formerIds[id] ?? id;
