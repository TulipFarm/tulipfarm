export const resumableRetry = {
  maximumAttempts: 10,
  initialInterval: '2 seconds',
  maximumInterval: '30 seconds',
} as const;
