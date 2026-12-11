export const recommendationKeys = { all: () => ['recommendations'] as const };
export const sourcePickerIntegration = {
  github: 'github',
  slack: 'slack',
  google: 'google-drive',
} as const;
