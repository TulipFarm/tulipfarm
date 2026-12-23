import type { z } from 'zod';
import type { providerSourceSchema } from '@tulipfarm/workflows/contracts';
import type { Brand } from '@tulipfarm/sprout/brand-icon';
import { WorkflowRequestError } from './api';

export type ProviderSource = z.infer<typeof providerSourceSchema>;
export type SourceApp = ProviderSource['provider'];

export const sourceApps: Record<SourceApp, { name: string; brand: Brand; initial: ProviderSource; token: string }> = {
  sheets: {
    name: 'Google Sheets',
    brand: 'google-sheets',
    initial: { provider: 'sheets', spreadsheetId: '', range: 'Sheet1!A2:Z1000', keyColumn: 0 },
    token:
      'A Google OAuth token with spreadsheets.readonly. Add drive.metadata.readonly to choose spreadsheets from a list.',
  },
  slack: {
    name: 'Slack',
    brand: 'slack',
    initial: { provider: 'slack', teamId: '', channelId: '', conversation: 'public' },
    token:
      'A Slack token that can read this conversation: channels:read and channels:history for a channel, im:read and im:history for a direct message.',
  },
  notion: {
    name: 'Notion',
    brand: 'notion',
    initial: { provider: 'notion', dataSourceId: '' },
    token: 'A Notion integration token. Share the database with that integration first.',
  },
  gmail: {
    name: 'Gmail',
    brand: 'gmail',
    initial: { provider: 'gmail', emailAddress: '', labelId: 'INBOX' },
    token: 'A Google OAuth token with gmail.readonly. Only new email details and snippets are read, never attachments.',
  },
  forms: {
    name: 'Google Forms',
    brand: 'google-forms',
    initial: { provider: 'forms', formId: '' },
    token:
      'A Google OAuth token with forms.responses.readonly and forms.body.readonly. Add drive.metadata.readonly to choose forms from a list.',
  },
  jira: {
    name: 'Jira',
    brand: 'jira',
    initial: { provider: 'jira', cloudId: '', projectKey: '' },
    token: 'A Jira Cloud OAuth token with read:jira-work, from someone who can browse the project.',
  },
  hubspot: {
    name: 'HubSpot',
    brand: 'hubspot',
    initial: { provider: 'hubspot', portalId: '', objectType: 'contacts' },
    token: 'A HubSpot private app or OAuth token that can read account info and the records you choose.',
  },
};

const failures: Record<string, string> = {
  credentials: 'The token is wrong or has expired. Paste a new one and try again.',
  permission: 'The token can’t read this source. Check what it’s allowed to read, then try again.',
  'rate-limited': 'The app is limiting requests. Wait a minute, then try again.',
  unavailable: 'The app didn’t respond. Try again in a few minutes.',
  'invalid-response': 'The app sent an answer we couldn’t read. Try again in a few minutes.',
  'source-invalid': 'These details don’t match the token. Check them and try again.',
  'limit-reached': 'You or this workspace has reached the limit for sources. Ask a teammate to share one of theirs.',
  'stale-generation': 'Someone changed this source while you were here. Close this and try again.',
};

export function sourceFailure(failure: WorkflowRequestError) {
  if ([401, 403, 404].includes(failure.status))
    return 'You no longer have access to do this. Ask the person who shared this source, or a workspace admin.';
  return failures[failure.code] ?? 'That didn’t work. Check the details and try again.';
}
