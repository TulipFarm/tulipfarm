export function compactSchema(schema: Record<string, unknown>) {
  return JSON.parse(
    JSON.stringify(schema, function (this: { format?: string }, key, value: unknown) {
      if (key === '$schema') return undefined;
      if (key === 'pattern' && (this.format || (typeof value === 'string' && value.length > 100))) return undefined;
      if (key === 'allOf' && Array.isArray(value)) {
        const kept = value.filter(
          part =>
            !(
              part !== null &&
              typeof part === 'object' &&
              !Array.isArray(part) &&
              Object.keys(part).join() === 'pattern'
            ),
        );
        return kept.length ? kept : undefined;
      }
      return value;
    }),
  );
}
