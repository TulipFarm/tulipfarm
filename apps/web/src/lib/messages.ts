import type { z } from 'zod';
import {
  approveMessageSchema,
  closeMessageSchema,
  draftMessageSchema,
  meetingHoursCommandSchema,
  messageOutcomeSchema,
  messageSettingsCommandSchema,
  messageSettingsViewSchema,
  type MessageAppId,
} from '@tulipfarm/messages/contracts';
import { proactivitySchema, type Proactivity } from '@tulipfarm/workspace-storage/proactivity-contracts';
import { googleRequest } from './google-workspace';

const settings = (id: string, app: MessageAppId) => `/workspaces/${encodeURIComponent(id)}/messages/settings/${app}`;
const item = (id: string, itemId: string) =>
  `/workspaces/${encodeURIComponent(id)}/messages/items/${encodeURIComponent(itemId)}`;

export const messageApi = {
  settings: (id: string, app: MessageAppId, signal?: AbortSignal) =>
    googleRequest(settings(id, app), messageSettingsViewSchema, 'GET', undefined, signal),
  configure: (id: string, app: MessageAppId, command: z.infer<typeof messageSettingsCommandSchema>) =>
    googleRequest(settings(id, app), messageSettingsViewSchema, 'POST', messageSettingsCommandSchema.parse(command)),
  setProactivity: (id: string, app: MessageAppId, value: Proactivity) =>
    googleRequest(
      `${settings(id, app)}/proactivity`,
      messageSettingsViewSchema,
      'POST',
      proactivitySchema.parse(value),
    ),
  setMeetingHours: (id: string, app: MessageAppId, value: z.infer<typeof meetingHoursCommandSchema>) =>
    googleRequest(
      `${settings(id, app)}/meeting-hours`,
      messageSettingsViewSchema,
      'POST',
      meetingHoursCommandSchema.parse(value),
    ),
  draft: (id: string, itemId: string, command: z.infer<typeof draftMessageSchema>) =>
    googleRequest(`${item(id, itemId)}/draft`, messageOutcomeSchema, 'POST', draftMessageSchema.parse(command)),
  approve: (id: string, itemId: string, command: z.infer<typeof approveMessageSchema>) =>
    googleRequest(
      `${item(id, itemId)}/approve`,
      messageOutcomeSchema,
      'POST',
      approveMessageSchema.parse(command),
      undefined,
      AbortSignal.timeout(90_000),
    ),
  close: (id: string, itemId: string, command: z.infer<typeof closeMessageSchema>) =>
    googleRequest(`${item(id, itemId)}/close`, messageOutcomeSchema, 'POST', closeMessageSchema.parse(command)),
};
