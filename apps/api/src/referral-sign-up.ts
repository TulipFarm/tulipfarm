import type { BetterAuthPlugin, GenericEndpointContext } from 'better-auth';
import { createAuthEndpoint } from 'better-auth/api';
import type { Pool } from 'pg';
import { z } from 'zod';
import { referralProgram } from '@tulipfarm/extensions';
import { referralCodeSchema } from '@tulipfarm/workspaces/contracts';
import { referralLinkExists } from '@tulipfarm/workspaces/referrals';

const cookie = 'tulipfarm.referral';

type CodeSource = Pick<GenericEndpointContext, 'path' | 'query' | 'getCookie'>;

export function rememberedReferral(context: Pick<CodeSource, 'getCookie'>) {
  return referralProgram() ? referralCodeSchema.safeParse(context.getCookie(cookie)).data : undefined;
}

export function referralCodeForSignUp(context: CodeSource | null) {
  if (!context || context.path === '/invitation/sign-in' || !referralProgram()) return undefined;
  const callback: unknown = context.query?.newUserCallbackURL;
  const linked =
    typeof callback === 'string' && URL.canParse(callback)
      ? referralCodeSchema.safeParse(new URL(callback).searchParams.get('ref')).data
      : undefined;
  return linked ?? rememberedReferral(context);
}

export function referralAuthPlugin(pool: Pick<Pool, 'query'>, secure: boolean) {
  return {
    id: 'referral-sign-up',
    endpoints: {
      rememberReferral: createAuthEndpoint(
        '/referral/remember',
        { method: 'POST', body: z.strictObject({ code: z.string().max(64) }), requireHeaders: true },
        async ctx => {
          const program = referralProgram();
          const code = referralCodeSchema.safeParse(ctx.body.code).data;
          if (!program || !code || !(await referralLinkExists(pool, code))) return ctx.json({ credits: null });
          ctx.setCookie(cookie, code, {
            httpOnly: true,
            sameSite: 'lax',
            secure,
            path: '/v1/auth',
            maxAge: 30 * 24 * 60 * 60,
          });
          return ctx.json({ credits: program.newUserCredits });
        },
      ),
    },
    rateLimit: [{ pathMatcher: path => path === '/referral/remember', window: 60, max: 30 }],
  } satisfies BetterAuthPlugin;
}
