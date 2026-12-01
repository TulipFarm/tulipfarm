export class OverrideRegistryError extends Error {
  override name = 'OverrideRegistryError';
}

export type OverrideRegistry<Slots extends Record<string, unknown>> = {
  get<K extends keyof Slots & string>(name: K): Slots[K];
  overriddenBy(name: keyof Slots & string): string | undefined;
  names(): (keyof Slots & string)[];
  apply(extensions: readonly WebExtension<Slots>[]): void;
  readonly sealed: boolean;
};

export type WebRegistrar<Slots extends Record<string, unknown>> = {
  override<K extends keyof Slots & string>(name: K, value: Slots[K]): void;
};

export type WebExtension<Slots extends Record<string, unknown>> = {
  readonly name: string;
  register(registrar: WebRegistrar<Slots>): void;
};

export function defineWebExtension<Slots extends Record<string, unknown>>(extension: WebExtension<Slots>) {
  return extension;
}

export function createOverrideRegistry<Slots extends Record<string, unknown>>(
  defaults: Slots,
): OverrideRegistry<Slots> {
  const declared = new Set(Object.keys(defaults));
  const overrides = new Map<string, { extension: string; value: unknown }>();
  let sealed = false;
  return {
    get(name) {
      if (!declared.has(name)) throw new OverrideRegistryError(`Unknown override "${name}"`);
      return (overrides.has(name) ? overrides.get(name)?.value : defaults[name]) as Slots[typeof name];
    },
    overriddenBy: name => overrides.get(name)?.extension,
    names: () => [...declared] as (keyof Slots & string)[],
    apply(extensions) {
      if (sealed) throw new OverrideRegistryError('Web extensions were already applied');
      const names = new Set<string>();
      for (const extension of extensions) {
        if (names.has(extension.name))
          throw new OverrideRegistryError(`Web extension "${extension.name}" is listed twice`);
        names.add(extension.name);
        extension.register({
          override(name, value) {
            if (sealed)
              throw new OverrideRegistryError(`Web extension "${extension.name}" overrode "${name}" after startup`);
            if (!declared.has(name))
              throw new OverrideRegistryError(`Web extension "${extension.name}" overrode unknown "${name}"`);
            const owner = overrides.get(name)?.extension;
            if (owner)
              throw new OverrideRegistryError(
                `Web extension "${extension.name}" cannot override "${name}": "${owner}" already did`,
              );
            overrides.set(name, { extension: extension.name, value });
          },
        });
      }
      sealed = true;
    },
    get sealed() {
      return sealed;
    },
  };
}

export type BrowserAnalyticsUser = { readonly emailDomain?: string };
export type BrowserAnalyticsWorkspace = { readonly id: string; readonly slug?: string; readonly name?: string };

export type BrowserAnalytics = {
  configured(): boolean;
  choose(accepted: boolean): void;
  start(): void;
  pageview(): void;
  identify(userId: string, user?: BrowserAnalyticsUser): void;
  workspace(workspace: BrowserAnalyticsWorkspace | undefined): void;
  capture(event: string, properties?: Record<string, unknown>): void;
  captureException(error: unknown): void;
  logout(): void;
};

const nothing = () => undefined;
export const noopBrowserAnalytics: BrowserAnalytics = {
  configured: () => false,
  choose: nothing,
  start: nothing,
  pageview: nothing,
  identify: nothing,
  workspace: nothing,
  capture: nothing,
  captureException: nothing,
  logout: nothing,
};

export function guardBrowserAnalytics(analytics: BrowserAnalytics): BrowserAnalytics {
  const guarded = {} as Record<keyof BrowserAnalytics, (...args: never[]) => unknown>;
  for (const name of Object.keys(noopBrowserAnalytics) as (keyof BrowserAnalytics)[]) {
    guarded[name] = (...args: never[]) => {
      try {
        return (analytics[name] as (...args: never[]) => unknown).apply(analytics, args);
      } catch {
        return name === 'configured' ? false : undefined;
      }
    };
  }
  return guarded as BrowserAnalytics;
}
