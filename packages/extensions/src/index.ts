export type * from './slots.ts';
export {
  appBuilder,
  appHost,
  AppHostConflictError,
  AppHostUnavailableError,
  appPublisher,
  browserHost,
  captureAnalytics,
  configuredExecutionBackend,
  creditGate,
  creditPricing,
  creditRates,
  creditUnitsForProviderCost,
  emitHook,
  executionBackend,
  extensionMigrations,
  ExtensionRegistrationError,
  flagProvider,
  flushExtensions,
  identifyAnalyticsGroup,
  identifyAnalyticsPerson,
  loadedExtensions,
  mcpHost,
  providerCostPricing,
  recordUsage,
  registerExtension,
  reportError,
  resetExtensions,
  referralProgram,
  referralReviewer,
  resourceMeter,
  shutdownExtensions,
  socialPlatformApps,
  unavailableAppHost,
  unlimitedCredits,
} from './registry.ts';
export {
  ExtensionLoadError,
  loadConfiguredExtensions,
  loadExtensions,
  parseExtensionSpecifiers,
  startExtensions,
  type LoadOptions,
} from './loader.ts';
import type { ServerExtension } from './slots.ts';

export function defineExtension(extension: ServerExtension): ServerExtension {
  return extension;
}
