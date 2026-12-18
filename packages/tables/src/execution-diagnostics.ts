export function executionDatabaseAttributes(error: unknown): Record<string, string> {
  const seen = new Set<object>();
  for (let depth = 0; depth < 8 && typeof error === 'object' && error !== null && !seen.has(error); depth++) {
    seen.add(error);
    if ('code' in error && typeof error.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)) {
      const attributes: Record<string, string> = { 'db.sqlstate': error.code };
      const fields = error.code.startsWith('42')
        ? (['message', 'schema', 'table', 'column'] as const)
        : (['schema', 'table', 'column'] as const);
      for (const field of fields) {
        if (field in error) {
          const value = (error as Record<string, unknown>)[field];
          if (typeof value === 'string')
            attributes[`db.${field}`] =
              field === 'message'
                ? Array.from(value.slice(0, 1024), character => (character.charCodeAt(0) < 32 ? ' ' : character)).join(
                    '',
                  )
                : value;
        }
      }
      return attributes;
    }
    error = 'cause' in error ? error.cause : undefined;
  }
  return {};
}
