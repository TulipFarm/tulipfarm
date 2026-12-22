import { z } from 'zod';

export const browserRefSchema = z
  .string()
  .regex(/^(?:f\d+)?e\d+$/, 'Use a ref from the latest snapshot, such as e12')
  .max(32);

export const browserUrlSchema = z
  .url({ protocol: /^https?$/ })
  .max(2048)
  .refine(value => !new URL(value).username && !new URL(value).password, 'URLs must not contain credentials');

export const browserActionSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('navigate'), url: browserUrlSchema }),
  z.strictObject({ action: z.literal('snapshot') }),
  z.strictObject({ action: z.literal('click'), ref: browserRefSchema }),
  z.strictObject({
    action: z.literal('type'),
    ref: browserRefSchema,
    text: z.string(),
    submit: z.boolean().default(false),
  }),
  z.strictObject({ action: z.literal('press'), key: z.string().min(1).max(64) }),
  z.strictObject({
    action: z.literal('select'),
    ref: browserRefSchema,
    values: z.array(z.string().max(500)).min(1).max(20),
  }),
  z.strictObject({ action: z.literal('scroll'), direction: z.enum(['up', 'down']) }),
  z.strictObject({ action: z.literal('back') }),
  z.strictObject({ action: z.literal('wait'), seconds: z.number().min(0.5).max(10) }),
]);
export type BrowserAction = z.infer<typeof browserActionSchema>;

export const browserSecretFieldSchema = z.strictObject({
  ref: browserRefSchema,
  kind: z.enum(['username', 'password']),
  value: z.string().min(1).max(4096),
});

export const browserTypeSecretSchema = z
  .strictObject({
    hosts: z.array(z.string().min(1).max(253)).min(1).max(10),
    fields: z.array(browserSecretFieldSchema).min(1).max(2),
    submit: browserRefSchema.optional(),
  })
  .refine(
    input => new Set(input.fields.map(field => field.kind)).size === input.fields.length,
    'Type at most one username and one password',
  )
  .refine(input => input.fields.some(field => field.kind === 'password'), 'A sign-in needs a password field')
  .refine(input => new Set(input.fields.map(field => field.ref)).size === input.fields.length, 'Use a field once');
export type BrowserTypeSecret = z.infer<typeof browserTypeSecretSchema>;

export const browserSessionIdSchema = z.uuid();

const hostPattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

export const browserSiteSchema = z
  .string()
  .trim()
  .toLowerCase()
  .transform(value => value.replace(/^www\./, ''))
  .pipe(z.string().regex(hostPattern, 'Use a site such as amazon.com'));

export function browserSiteOf(url: string): string | null {
  try {
    const { protocol, hostname } = new URL(url);
    if (protocol !== 'http:' && protocol !== 'https:') return null;
    const parsed = browserSiteSchema.safeParse(hostname);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export const browserAllowedSitesSchema = z.array(browserSiteSchema).min(1).max(50);

export function siteAllows(sites: readonly string[], hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return sites.some(site => host === site || host.endsWith(`.${site}`));
}

export const browserOpenSchema = z.strictObject({
  hardDeadline: z.int().positive().optional(),
  sessionId: z.uuid(),
  workspaceId: z.uuid().optional(),
  allowedSites: browserAllowedSitesSchema.optional(),
});
export type BrowserOpen = z.infer<typeof browserOpenSchema>;

export function siteIncludes(site: string, domain: string): boolean {
  const host = domain.toLowerCase().replace(/^\./, '');
  return host === site || host.endsWith(`.${site}`) || (site.endsWith(`.${host}`) && host.includes('.'));
}

export const browserCookieSchema = z.object({
  name: z.string().max(4096),
  value: z.string().max(16_384),
  domain: z.string().min(1).max(253),
  path: z.string().max(2048),
  expires: z.number(),
  httpOnly: z.boolean(),
  secure: z.boolean(),
  sameSite: z.enum(['Strict', 'Lax', 'None']),
});

export const browserSiteStateSchema = z.object({
  cookies: z.array(browserCookieSchema).max(1000),
  origins: z
    .array(
      z.object({
        origin: z.string().max(2048),
        localStorage: z.array(z.object({ name: z.string().max(4096), value: z.string() })).max(2000),
      }),
    )
    .max(100),
});
export type BrowserSiteState = z.infer<typeof browserSiteStateSchema>;

export const browserLoadedLoginSchema = z.strictObject({
  id: z.uuid(),
  site: z.string(),
  signedOut: z.boolean(),
});
export type BrowserLoadedLogin = z.infer<typeof browserLoadedLoginSchema>;

export const browserLoadLoginSchema = z.strictObject({
  id: z.uuid(),
  site: browserSiteSchema,
  state: browserSiteStateSchema,
});
export type BrowserLoadLogin = z.infer<typeof browserLoadLoginSchema>;

export const browserSiteStateRequestSchema = z.strictObject({ site: browserSiteSchema });

export const browserSessionStateSchema = z.object({
  sessionId: browserSessionIdSchema,
  url: z.string(),
  title: z.string(),
  needsPerson: z.string().nullable(),
  signIn: z.string().nullable(),
  logins: z.array(browserLoadedLoginSchema),
  openedAt: z.string().optional(),
  activeAt: z.string().optional(),
  closesAt: z.string().optional(),
  hardDeadline: z.int().positive().optional(),
});
export type BrowserSessionState = z.infer<typeof browserSessionStateSchema>;

export const browserFileBytes = 10 * 1024 * 1024;

export const browserDownloadSchema = z.strictObject({
  id: z.uuid(),
  name: z.string().min(1).max(255),
  size: z.int().min(0),
});
export type BrowserDownload = z.infer<typeof browserDownloadSchema>;

export const browserUploadSchema = z.strictObject({
  ref: browserRefSchema,
  name: z.string().trim().min(1).max(255),
  mediaType: z
    .string()
    .max(255)
    .regex(/^[\w.+-]+\/[\w.+-]+$/, 'Use a media type such as application/pdf'),
});
export type BrowserUpload = z.infer<typeof browserUploadSchema>;

export const browserActionResultSchema = z.strictObject({
  state: browserSessionStateSchema,
  snapshot: z.string(),
  truncated: z.boolean(),
  screenshot: z.string().optional(),
  notice: z.string().optional(),
  downloads: z.array(browserDownloadSchema).optional(),
});
export type BrowserActionResult = z.infer<typeof browserActionResultSchema>;

export const browserNeedsPersonSchema = z.strictObject({
  reason: z.string().trim().min(1).max(500),
  signIn: browserSiteSchema.optional(),
});
export type BrowserNeedsPerson = z.infer<typeof browserNeedsPersonSchema>;

const coordinate = z.number().min(0).max(4096);
const modifiers = z.int().min(0).max(15).default(0);

export const browserInputSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('mouse'),
    event: z.enum(['mousePressed', 'mouseReleased', 'mouseMoved']),
    x: coordinate,
    y: coordinate,
    button: z.enum(['none', 'left', 'middle', 'right']).default('left'),
    clickCount: z.int().min(0).max(3).default(1),
    modifiers,
  }),
  z.strictObject({
    type: z.literal('wheel'),
    x: coordinate,
    y: coordinate,
    deltaX: z.number().min(-5000).max(5000),
    deltaY: z.number().min(-5000).max(5000),
  }),
  z.strictObject({
    type: z.literal('key'),
    event: z.enum(['keyDown', 'keyUp']),
    key: z.string().min(1).max(64),
    code: z.string().max(64).default(''),
    text: z.string().max(8).optional(),
    modifiers,
  }),
  z.strictObject({ type: z.literal('text'), text: z.string().min(1).max(2000) }),
  z.strictObject({ type: z.literal('copy') }),
]);
export type BrowserInput = z.infer<typeof browserInputSchema>;

export const browserInputsSchema = z.union([browserInputSchema, z.array(browserInputSchema).min(1).max(50)]);
export type BrowserInputs = z.infer<typeof browserInputsSchema>;

export const browserViewport = { width: 1280, height: 800 } as const;

export const browserFrameSchema = z.strictObject({
  data: z.string(),
  width: z.number(),
  height: z.number(),
});
export type BrowserFrame = z.infer<typeof browserFrameSchema>;

export const browserClipboardSchema = z.strictObject({
  text: z.string().min(1).max(65_536),
});
export type BrowserClipboard = z.infer<typeof browserClipboardSchema>;

export const browserHostErrorCodeSchema = z.enum([
  'session-not-found',
  'address-denied',
  'destination-denied',
  'field-refused',
  'ref-not-found',
  'download-not-found',
  'action-failed',
  'capacity',
  'browser-busy',
  'invalid-request',
]);
export type BrowserHostErrorCode = z.infer<typeof browserHostErrorCodeSchema>;
export const browserHostErrorSchema = z.strictObject({
  error: browserHostErrorCodeSchema,
  message: z.string(),
  position: z.int().positive().optional(),
});
