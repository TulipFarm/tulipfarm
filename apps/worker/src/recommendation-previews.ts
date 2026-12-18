import { z } from 'zod';
import { createGitHubAccounts, githubConfiguration } from '@tulipfarm/github';
import { integrationCredentialKeyring } from '@tulipfarm/integrations';
import {
  recommendationPreviewSchema,
  type Recommendation,
  type RecommendationPreview,
  type RecommendationPreviewItem,
  type RecommendationSignals,
} from '@tulipfarm/recommendations';
import type { WorkspaceRuntime } from '@tulipfarm/workspaces/storage';
import { googleOperations } from './google-composition.ts';

export type PreviewProvider = 'gmail' | 'google-calendar' | 'github';
export type SampledProviderPreviews = Partial<Record<PreviewProvider, RecommendationPreview>>;

export type RecommendationPreviewSampler = (input: {
  workspaceId: string;
  userId: string;
  signals: RecommendationSignals;
}) => Promise<SampledProviderPreviews>;

type GoogleReader = {
  read(workspaceId: string, userId: string, input: unknown): Promise<{ data?: unknown }>;
};

type GitHubPreviewClient = {
  list(
    workspaceId: string,
    userId: string,
  ): Promise<{
    accounts: Array<{
      id: string;
      state: string;
      useForChat?: boolean;
      identity?: { login: string } | null;
    }>;
  }>;
  withCredential<T>(
    workspaceId: string,
    principal: string,
    id: string,
    operation: (credential: { accessToken: string; identity: { login: string } }) => Promise<T>,
  ): Promise<T>;
};

const gmailListDataSchema = z.object({
  messages: z.array(z.object({ id: z.string().min(1) })).optional(),
});

const gmailMessageDataSchema = z.object({
  payload: z
    .object({
      headers: z
        .array(
          z.object({
            name: z.string(),
            value: z.string(),
          }),
        )
        .optional(),
    })
    .optional(),
});

const calendarEventsDataSchema = z.object({
  items: z
    .array(
      z.object({
        summary: z.string().optional(),
        start: z
          .object({
            dateTime: z.string().optional(),
            date: z.string().optional(),
          })
          .optional(),
        attendees: z.array(z.unknown()).optional(),
      }),
    )
    .optional(),
});

const githubSearchDataSchema = z.object({
  items: z
    .array(
      z.object({
        number: z.number().int().positive(),
        title: z.string(),
        repository_url: z.string().optional(),
        pull_request: z.unknown().optional(),
      }),
    )
    .optional(),
});

const providerTimeoutMs = 3_000;

function trimText(value: string, maxLength: number): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

function simplifySender(from: string): string {
  const clean = from.replace(/\s+/g, ' ').trim();
  const angle = clean.indexOf('<');
  if (angle > 0) {
    const name = clean
      .slice(0, angle)
      .replace(/^["']|["']$/g, '')
      .trim();
    if (name) return trimText(name, 80);
  }
  return trimText(clean.replace(/[<>]/g, ''), 80);
}

function shortDateLabel(raw: string): string | undefined {
  const timestamp = Date.parse(raw);
  if (Number.isNaN(timestamp)) return undefined;
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(new Date(timestamp));
}

function shortEventStart(
  start: { dateTime?: string | undefined; date?: string | undefined } | undefined,
): string | undefined {
  if (!start) return undefined;
  if (start.dateTime) {
    const date = new Date(start.dateTime);
    if (!Number.isNaN(date.getTime())) {
      return new Intl.DateTimeFormat('en-US', {
        weekday: 'short',
        hour: 'numeric',
        minute: '2-digit',
        timeZone: 'UTC',
      }).format(date);
    }
  }
  if (start.date) return shortDateLabel(start.date);
  return undefined;
}

function repoFromApiUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const match = /\/repos\/([^/]+\/[^/]+)$/.exec(url);
  return match?.[1] ? trimText(match[1], 80) : undefined;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('sample-timeout')), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function sampleGmailPreview(
  google: GoogleReader,
  workspaceId: string,
  userId: string,
  now: Date,
): Promise<RecommendationPreview | null> {
  const listed = await withTimeout(
    google.read(workspaceId, userId, {
      operation: { kind: 'gmail.messages.list', q: 'newer_than:7d -in:chats', maxResults: 3 },
    }),
    providerTimeoutMs,
  );
  const parsedList = gmailListDataSchema.safeParse(listed.data);
  const ids = parsedList.success ? (parsedList.data.messages ?? []).slice(0, 3).map(m => m.id) : [];
  if (ids.length === 0) return null;

  const details = await Promise.allSettled(
    ids.map(messageId =>
      withTimeout(
        google.read(workspaceId, userId, {
          operation: { kind: 'gmail.messages.get', messageId, format: 'metadata' },
        }),
        providerTimeoutMs,
      ),
    ),
  );

  const items: RecommendationPreviewItem[] = [];
  for (const result of details) {
    if (result.status !== 'fulfilled') continue;
    const parsed = gmailMessageDataSchema.safeParse(result.value.data);
    if (!parsed.success) continue;
    const headers = parsed.data.payload?.headers ?? [];
    const header = (name: string) =>
      headers.find(entry => entry.name.toLowerCase() === name.toLowerCase())?.value ?? '';
    const subject = trimText(header('Subject') || '(No subject)', 120);
    const from = header('From');
    const date = shortDateLabel(header('Date'));
    items.push({
      title: subject,
      ...(from ? { subtitle: simplifySender(from) } : {}),
      ...(date ? { meta: date } : {}),
    });
  }

  if (items.length === 0) return null;
  return recommendationPreviewSchema.parse({
    kind: 'live',
    sourceLabel: 'Gmail · last 7 days',
    summary: `Sampled ${items.length} recent ${items.length === 1 ? 'thread' : 'threads'} from your inbox`,
    items,
    sampledAt: now.toISOString(),
  });
}

async function sampleCalendarPreview(
  google: GoogleReader,
  workspaceId: string,
  userId: string,
  now: Date,
): Promise<RecommendationPreview | null> {
  const horizon = new Date(now.getTime() + 7 * 24 * 3_600_000);
  const listed = await withTimeout(
    google.read(workspaceId, userId, {
      operation: {
        kind: 'calendar.events.list',
        calendarId: 'primary',
        timeMin: now.toISOString(),
        timeMax: horizon.toISOString(),
        singleEvents: true,
        orderBy: 'startTime',
        maxResults: 3,
      },
    }),
    providerTimeoutMs,
  );
  const parsed = calendarEventsDataSchema.safeParse(listed.data);
  const events = parsed.success ? (parsed.data.items ?? []).slice(0, 3) : [];
  if (events.length === 0) return null;

  const items: RecommendationPreviewItem[] = events.map(event => {
    const attendeeCount = event.attendees?.length ?? 0;
    const meta = shortEventStart(event.start);
    return {
      title: trimText(event.summary?.trim() || 'Untitled meeting', 120),
      ...(attendeeCount > 0 ? { subtitle: `${attendeeCount} ${attendeeCount === 1 ? 'attendee' : 'attendees'}` } : {}),
      ...(meta ? { meta } : {}),
    };
  });

  return recommendationPreviewSchema.parse({
    kind: 'live',
    sourceLabel: 'Google Calendar · next 7 days',
    summary: `Found ${items.length} upcoming ${items.length === 1 ? 'meeting' : 'meetings'} on your primary calendar`,
    items,
    sampledAt: now.toISOString(),
  });
}

async function sampleGitHubPreview(
  github: GitHubPreviewClient,
  fetcher: typeof fetch,
  workspaceId: string,
  userId: string,
  now: Date,
): Promise<RecommendationPreview | null> {
  const listed = await withTimeout(github.list(workspaceId, userId), providerTimeoutMs);
  const account = listed.accounts.find(entry => entry.state === 'connected' && entry.useForChat !== false);
  if (!account) return null;

  const since = new Date(now.getTime() - 7 * 24 * 3_600_000).toISOString().slice(0, 10);
  const data = await withTimeout(
    github.withCredential(workspaceId, userId, account.id, async credential => {
      const login = credential.identity.login;
      const query = encodeURIComponent(`involves:${login} is:open updated:>=${since}`);
      const response = await fetcher(
        `https://api.github.com/search/issues?q=${query}&sort=updated&order=desc&per_page=3`,
        {
          method: 'GET',
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${credential.accessToken}`,
            'User-Agent': 'TulipFarm-Recommendations',
            'X-GitHub-Api-Version': '2022-11-28',
          },
          signal: AbortSignal.timeout(providerTimeoutMs),
        },
      );
      if (!response.ok) return null;
      return response.json();
    }),
    providerTimeoutMs,
  );
  if (!data) return null;

  const parsed = githubSearchDataSchema.safeParse(data);
  const issues = parsed.success ? (parsed.data.items ?? []).slice(0, 3) : [];
  if (issues.length === 0) return null;

  const items: RecommendationPreviewItem[] = issues.map(entry => {
    const repo = repoFromApiUrl(entry.repository_url);
    const kindPrefix = entry.pull_request ? 'PR' : 'Issue';
    return {
      title: trimText(entry.title, 120),
      ...(repo ? { subtitle: repo } : {}),
      meta: `${kindPrefix} #${entry.number}`,
    };
  });

  return recommendationPreviewSchema.parse({
    kind: 'live',
    sourceLabel: 'GitHub · last 7 days',
    summary: `Sampled ${items.length} active open ${items.length === 1 ? 'item' : 'items'} involving you`,
    items,
    sampledAt: now.toISOString(),
  });
}

export function createLiveRecommendationPreviewSampler(
  runtime: WorkspaceRuntime,
  options?: {
    google?: GoogleReader | null;
    github?: GitHubPreviewClient | null;
    fetcher?: typeof fetch;
    now?: () => Date;
    env?: NodeJS.ProcessEnv;
  },
): RecommendationPreviewSampler {
  const env = options?.env ?? process.env;
  const fetcher = options?.fetcher ?? fetch;
  const now = options?.now ?? (() => new Date());

  const getGoogle = (): GoogleReader | null => {
    if (options?.google !== undefined) return options.google;
    try {
      return googleOperations(runtime);
    } catch {
      return null;
    }
  };

  const getGitHub = (): GitHubPreviewClient | null => {
    if (options?.github !== undefined) return options.github;
    try {
      const configuration = githubConfiguration(env);
      if (!configuration) return null;
      return createGitHubAccounts({
        runtime,
        configuration,
        keyring: integrationCredentialKeyring(env),
      });
    } catch {
      return null;
    }
  };

  return async ({ workspaceId, userId, signals }) => {
    const sampledAt = now();
    const tasks: Array<Promise<[PreviewProvider, RecommendationPreview | null]>> = [];
    const wantsGmail = signals.gmail === true;
    const wantsCalendar = signals.googleCalendar === true;
    const wantsGitHub = signals.github === true;

    const google = wantsGmail || wantsCalendar ? getGoogle() : null;
    if (google && wantsGmail) {
      tasks.push(
        sampleGmailPreview(google, workspaceId, userId, sampledAt)
          .then((preview): [PreviewProvider, RecommendationPreview | null] => ['gmail', preview])
          .catch((): [PreviewProvider, RecommendationPreview | null] => ['gmail', null]),
      );
    }
    if (google && wantsCalendar) {
      tasks.push(
        sampleCalendarPreview(google, workspaceId, userId, sampledAt)
          .then((preview): [PreviewProvider, RecommendationPreview | null] => ['google-calendar', preview])
          .catch((): [PreviewProvider, RecommendationPreview | null] => ['google-calendar', null]),
      );
    }
    if (wantsGitHub) {
      const github = getGitHub();
      if (github) {
        tasks.push(
          sampleGitHubPreview(github, fetcher, workspaceId, userId, sampledAt)
            .then((preview): [PreviewProvider, RecommendationPreview | null] => ['github', preview])
            .catch((): [PreviewProvider, RecommendationPreview | null] => ['github', null]),
        );
      }
    }

    if (tasks.length === 0) return {};
    const results = await Promise.all(tasks);
    const previews: SampledProviderPreviews = {};
    for (const [provider, preview] of results) {
      if (preview) previews[provider] = preview;
    }
    return previews;
  };
}

export function attachRecommendationPreviews(
  items: readonly Recommendation[],
  previews: SampledProviderPreviews,
): Recommendation[] {
  return items.map(item => {
    if (item.kind !== 'prompt' || item.preview) return item;
    for (const brand of item.brands) {
      if (brand === 'gmail' || brand === 'google-calendar' || brand === 'github') {
        const matched = previews[brand];
        if (matched) return { ...item, preview: matched };
      }
    }
    return item;
  });
}
