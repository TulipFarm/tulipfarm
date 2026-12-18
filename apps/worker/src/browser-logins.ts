import { siteAllows, siteIncludes, type BrowserHostClient } from '@tulipfarm/browser';
import type { BrowserLogins, BrowserLoginsPrincipal } from '@tulipfarm/browser/logins';
import type { MemberBrowserProfileStore } from '@tulipfarm/browser/profile';
import { errorAttributes, log } from '@tulipfarm/observability';

export async function autoLoadBrowserLogins(input: {
  client: BrowserHostClient;
  logins: BrowserLogins;
  workspaceId: string;
  sessionId: string;
  actor: BrowserLoginsPrincipal;
  skipSites?: readonly string[] | undefined;
  skipLoginIds?: readonly string[] | undefined;
  allowedSites?: readonly string[] | undefined;
}) {
  const { client, logins, workspaceId, sessionId, actor, skipSites, skipLoginIds, allowedSites } = input;
  if (!logins.capabilities().enabled) return;
  try {
    const available = (await logins.list(workspaceId, actor))
      .filter(login => login.canUse && login.status === 'active')
      .filter(login => !allowedSites?.length || siteAllows(allowedSites, login.site))
      .sort((a, b) => {
        const aTime = a.lastUsedAt ?? a.savedAt;
        const bTime = b.lastUsedAt ?? b.savedAt;
        return bTime.localeCompare(aTime);
      });
    const loadedSites = [...(skipSites ?? [])];
    const seenIds = new Set(skipLoginIds ?? []);
    for (const entry of available) {
      if (seenIds.has(entry.id)) continue;
      if (loadedSites.some(site => siteIncludes(site, entry.site) || siteIncludes(entry.site, site))) continue;
      try {
        const state = await logins.use(workspaceId, actor, entry.id);
        await client.loadLogin(sessionId, { id: state.id, site: state.site, state: state.state });
        loadedSites.push(state.site);
        seenIds.add(state.id);
      } catch (error) {
        log('warn', 'activity', 'call_failed', { operation: 'browser.login-autoload', ...errorAttributes(error) });
      }
    }
  } catch (error) {
    log('warn', 'activity', 'call_failed', { operation: 'browser.login-autoload', ...errorAttributes(error) });
  }
}

export async function savePersonalBrowserProfile(input: {
  client: BrowserHostClient;
  logins: BrowserLogins;
  profiles: MemberBrowserProfileStore;
  workspaceId: string;
  sessionId: string;
  actor: BrowserLoginsPrincipal;
  expectedVersion?: number | undefined;
  skip?: boolean | undefined;
}) {
  const { client, logins, profiles, workspaceId, sessionId, actor, expectedVersion, skip } = input;
  if (skip || !profiles.enabled()) return;
  try {
    const state = await client.state(sessionId);
    if (!state) return;
    let excludeSites: string[] = [];
    if (state.logins.length && logins.capabilities().enabled) {
      const manageable = new Set(
        (await logins.list(workspaceId, actor)).filter(login => login.canManage).map(login => login.id),
      );
      excludeSites = state.logins.filter(login => !manageable.has(login.id)).map(login => login.site);
    }
    const snapshot = await client.storageState(sessionId);
    const outcome = await profiles.save(workspaceId, actor, snapshot, {
      excludeSites,
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    });
    if (outcome !== 'saved') {
      log('info', 'activity', 'call_completed', { operation: 'browser.profile-save', outcome });
    }
  } catch (error) {
    log('warn', 'activity', 'call_failed', { operation: 'browser.profile-save', ...errorAttributes(error) });
  }
}

export async function saveBackBrowserLogins(input: {
  client: BrowserHostClient;
  logins: BrowserLogins;
  workspaceId: string;
  sessionId: string;
  actor: BrowserLoginsPrincipal;
}) {
  const { client, logins, workspaceId, actor, sessionId } = input;
  if (!logins.capabilities().enabled) return;
  try {
    const state = await client.state(sessionId);
    for (const login of state?.logins ?? []) {
      try {
        const saved = login.signedOut
          ? await logins.saveBack(workspaceId, actor, { id: login.id, signedOut: true })
          : await logins.saveBack(workspaceId, actor, {
              id: login.id,
              signedOut: false,
              state: await client.siteState(sessionId, login.site),
            });
        if (saved === 'skipped')
          log('info', 'activity', 'call_completed', { operation: 'browser.login-save-back', outcome: 'skipped' });
      } catch (error) {
        log('warn', 'activity', 'call_failed', { operation: 'browser.login-save-back', ...errorAttributes(error) });
      }
    }
  } catch (error) {
    log('warn', 'activity', 'call_failed', { operation: 'browser.login-save-back', ...errorAttributes(error) });
  }
}

export async function endRunBrowser(input: {
  client: BrowserHostClient;
  logins: BrowserLogins;
  workspaceId: string;
  sessionId: string;
  owner: () => Promise<BrowserLoginsPrincipal | undefined>;
  saveTaskState?: () => Promise<void>;
}) {
  const { client, sessionId } = input;
  if (!(await client.state(sessionId))) return;
  const actor = await input.owner();
  if (actor) await saveBackBrowserLogins({ ...input, actor });
  if (input.saveTaskState) {
    try {
      await input.saveTaskState();
    } catch (error) {
      log('warn', 'activity', 'call_failed', { operation: 'browser.task-state-save', ...errorAttributes(error) });
    }
  }
  await client.close(sessionId);
}
