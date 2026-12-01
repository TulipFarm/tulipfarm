import type { ComponentType } from 'react';
import {
  createOverrideRegistry,
  defineWebExtension,
  guardBrowserAnalytics,
  noopBrowserAnalytics,
  type BrowserAnalytics,
  type WebExtension,
} from '@tulipfarm/extensions/web';
import webExtensions from 'virtual:tulipfarm-web-extensions';

export type CreditBalance = { available: number | null; granted: number | null; grace?: number | null };
export type SidebarCreditsProps = { workspaceId: string; slug: string };

export const creditsAreUnlimited = (balance: CreditBalance) => balance.available === null || balance.granted === null;

function UnlimitedCredits(_props: SidebarCreditsProps) {
  return null;
}

export type WebSlots = {
  analytics: BrowserAnalytics;
  credits: ComponentType<SidebarCreditsProps>;
};

export const overrides = createOverrideRegistry<WebSlots>({
  analytics: noopBrowserAnalytics,
  credits: UnlimitedCredits,
});
overrides.apply(webExtensions);

export const analytics = guardBrowserAnalytics(overrides.get('analytics'));

export const defineTulipfarmWebExtension = (extension: WebExtension<WebSlots>) => defineWebExtension(extension);
