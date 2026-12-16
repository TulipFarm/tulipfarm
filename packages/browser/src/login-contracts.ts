import { z } from 'zod';
import { grantSchema } from '@tulipfarm/secrets/contracts';
import { browserSiteSchema } from './contracts.ts';

export const browserLoginNameSchema = z.string().trim().min(1).max(80);

export const saveBrowserLoginSchema = z.strictObject({ name: browserLoginNameSchema, site: browserSiteSchema });
export type SaveBrowserLogin = z.input<typeof saveBrowserLoginSchema>;

export const shareBrowserLoginSchema = z.strictObject({ grants: z.array(grantSchema).max(50) });

export const shareBrowserProfileSiteSchema = z.strictObject({
  name: browserLoginNameSchema,
  site: browserSiteSchema,
  grants: z.array(grantSchema).max(50).optional(),
});
export type ShareBrowserProfileSite = z.input<typeof shareBrowserProfileSiteSchema>;

export const browserLoginStatusSchema = z.enum(['active', 'needs-sign-in', 'suspended']);
export type BrowserLoginStatus = z.infer<typeof browserLoginStatusSchema>;

export const browserLoginSummarySchema = z.strictObject({
  id: z.uuid(),
  name: z.string(),
  site: z.string(),
  ownerMembershipId: z.uuid(),
  status: browserLoginStatusSchema,
  grants: z.array(grantSchema),
  canManage: z.boolean(),
  canUse: z.boolean(),
  createdAt: z.string(),
  savedAt: z.string(),
  lastUsedAt: z.string().nullable(),
});
export type BrowserLoginSummary = z.infer<typeof browserLoginSummarySchema>;

export const memberBrowserProfileSummarySchema = z.strictObject({
  sites: z.array(z.string()),
  savedAt: z.string().nullable(),
});
export type MemberBrowserProfileSummary = z.infer<typeof memberBrowserProfileSummarySchema>;

export const browserLoginErrorCodeSchema = z.enum([
  'disabled',
  'invalid-input',
  'unavailable',
  'too-large',
  'project-chat',
]);
export type BrowserLoginErrorCode = z.infer<typeof browserLoginErrorCodeSchema>;

export class BrowserLoginError extends Error {
  readonly code: BrowserLoginErrorCode;
  constructor(code: BrowserLoginErrorCode, message: string = code) {
    super(message);
    this.name = 'BrowserLoginError';
    this.code = code;
  }
}
