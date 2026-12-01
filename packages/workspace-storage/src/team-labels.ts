const labels: Record<string, string> = { _admin: 'Admin', _everyone: 'Everyone' };

export const teamLabel = (name: string) => labels[name] ?? name;
